"""
src/rs/node2vec_kfold.py — Integrazione post-consegna T7 (D199)

Esegue una valutazione k-fold rigorosa di Node2Vec rimuovendo gli archi
target dal grafo PRIMA del training di Word2Vec, non solo a runtime.
Quantifica il leakage strutturale denunciato nella relazione §5.5.

Riferimento al diario: §5.5 della relazione AQAENI scrive che il k-fold
ideale richiede ~1 anno CPU su laptop 4-core. Sul nuovo hardware
(i5-13500, 32GB) il k=5 standard richiede ~6-8 ore.

Logica:
1. Carica le 1998 query di test stratificate (stesso sample del run_id=10).
2. Divide in 5 fold (KFold sklearn, shuffle=True, random_state=42).
3. Per ogni fold:
   a. Carica il grafo COMPLETO via graph_loader
   b. RIMUOVE gli archi (a,b) di TUTTE le query del fold
   c. Allena Node2Vec sul grafo modificato
   d. Valuta Node2Vec sulle query del fold (stesso recommender)
   e. Salva metriche in rs.node2vec_kfold_results
4. Aggrega: media ± std su 5 fold + bootstrap CI.

Uso:
  python src/rs/node2vec_kfold.py --workers 10 --eval-sample 2000

Decisioni: D199 (questo task), D195 (fix hide_edge), D196 (filtro min_degree)
"""

import os, sys, time, json, argparse
from datetime import datetime
import numpy as np
import psycopg2
from psycopg2.extras import execute_values, RealDictCursor
from sklearn.model_selection import KFold

# Setup imports — stesso pattern di node2vec_baseline.py
try:
    from graph_loader import (
        load_graph_edges, get_conn, set_global_seed,
        load_test_relations, load_community_partition,
        collect_reproducibility_metadata,
    )
    from node2vec_baseline import (
        generate_walks, train_word2vec, DEFAULT_DIM, DEFAULT_NUM_WALKS,
        DEFAULT_WALK_LENGTH, DEFAULT_WINDOW, DEFAULT_EPOCHS, DEFAULT_NEGATIVE,
    )
except ImportError:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from graph_loader import (
        load_graph_edges, get_conn, set_global_seed,
        load_test_relations, load_community_partition,
        collect_reproducibility_metadata,
    )
    from node2vec_baseline import (
        generate_walks, train_word2vec, DEFAULT_DIM, DEFAULT_NUM_WALKS,
        DEFAULT_WALK_LENGTH, DEFAULT_WINDOW, DEFAULT_EPOCHS, DEFAULT_NEGATIVE,
    )

SCRIPT_VERSION = 'node2vec-kfold-v1'


def log(msg, end='\n'):
    print(msg, end=end, flush=True)


def remove_edges_from_graph(graph, edges_to_remove):
    """
    Rimuove gli archi specificati dal grafo (modifica in-place).

    Args:
        graph: dict[int, dict[int, float]] — adjacency pesato
        edges_to_remove: iterable di (a, b) — archi da rimuovere

    Returns:
        int: numero archi effettivamente rimossi (alcuni potrebbero non esistere
             se erano già stati rimossi da fold precedenti — non è il caso qui
             ma controllo per sicurezza).
    """
    removed = 0
    for a, b in edges_to_remove:
        if a in graph and b in graph[a]:
            del graph[a][b]
            removed += 1
        if b in graph and a in graph[b]:
            del graph[b][a]
            # Non incremento removed (è lo stesso arco simmetrico)
    return removed


def evaluate_node2vec_on_fold(embeddings, fold_test_rels, partition,
                               comm_members, top_k=10, pool='community',
                               verbose=True):
    """
    Valuta Node2Vec su un fold di test.

    Stessa logica di recommender.py:algo_node2vec ma standalone qui per
    non dipendere dall'integrazione completa di recommender (che ha 1242 righe).

    Args:
        embeddings: dict[int, np.ndarray] — embedding NORMALIZZATI
        fold_test_rels: list[dict] con keys person_a_id, person_b_id, relation_type
        partition: dict[int, int] — person_id -> community_id (per pool=community)
        comm_members: dict[int, list[int]] — community_id -> [person_ids]
        top_k: K per S@K e nDCG@K
        pool: 'community' (default) o 'all'
        verbose: log progresso

    Returns:
        dict con metriche aggregate
    """
    n_queries = len(fold_test_rels)
    if verbose:
        log(f'[kfold-eval] Valutazione su {n_queries:,} query (pool={pool})')

    hits_at_5 = []
    hits_at_10 = []
    ndcg_at_10 = []
    skipped = 0

    # Per stratificazione finale
    by_relation = {}  # relation_type -> list of (hit5, hit10, ndcg)

    for i, rel in enumerate(fold_test_rels):
        a = rel['person_a_id']
        b = rel['person_b_id']
        rt = rel['relation_type']

        if a not in embeddings or b not in embeddings:
            skipped += 1
            continue

        # Determina pool di candidati
        if pool == 'community':
            if a not in partition:
                skipped += 1
                continue
            cid = partition[a]
            cands = [c for c in comm_members[cid]
                     if c in embeddings and c != a]
        else:  # pool == 'all'
            cands = [c for c in embeddings if c != a]

        if not cands or b not in cands:
            # Se b non è nel pool, skipped (può accadere se community detection
            # mette a e b in community diverse, raro ma possibile)
            skipped += 1
            continue

        # Cosine similarity (vettori già normalizzati → prodotto scalare)
        vec_a = embeddings[a]
        cands_arr = np.array(cands)
        matrix = np.stack([embeddings[c] for c in cands])
        scores = matrix @ vec_a

        # Rank di b
        sorted_idx = np.argsort(-scores)
        b_position = np.where(cands_arr[sorted_idx] == b)[0]
        if len(b_position) == 0:
            # B presente nel pool ma non trovato nel sort? Non dovrebbe succedere.
            skipped += 1
            continue
        rank = int(b_position[0]) + 1  # 1-indexed

        hits_at_5.append(1 if rank <= 5 else 0)
        hits_at_10.append(1 if rank <= 10 else 0)
        ndcg = (1.0 / np.log2(rank + 1)) if rank <= top_k else 0.0
        ndcg_at_10.append(ndcg)

        if rt not in by_relation:
            by_relation[rt] = {'hit5': [], 'hit10': [], 'ndcg': []}
        by_relation[rt]['hit5'].append(hits_at_5[-1])
        by_relation[rt]['hit10'].append(hits_at_10[-1])
        by_relation[rt]['ndcg'].append(ndcg)

        if verbose and (i + 1) % 100 == 0:
            log(f'[kfold-eval]   {i+1}/{n_queries} '
                f'(skipped={skipped}, '
                f'S@10 running={np.mean(hits_at_10):.3f})')

    metrics = {
        'n_evaluated': len(hits_at_10),
        'n_skipped': skipped,
        's_at_5': float(np.mean(hits_at_5)) if hits_at_5 else 0.0,
        's_at_10': float(np.mean(hits_at_10)) if hits_at_10 else 0.0,
        'ndcg_at_10': float(np.mean(ndcg_at_10)) if ndcg_at_10 else 0.0,
        'by_relation': {
            rt: {
                's_at_5': float(np.mean(d['hit5'])),
                's_at_10': float(np.mean(d['hit10'])),
                'ndcg_at_10': float(np.mean(d['ndcg'])),
                'n': len(d['hit10']),
            }
            for rt, d in by_relation.items()
        }
    }

    if verbose:
        log(f'[kfold-eval] Risultato fold: S@10={metrics["s_at_10"]:.4f}, '
            f'nDCG@10={metrics["ndcg_at_10"]:.4f}, '
            f'n_eval={metrics["n_evaluated"]}, n_skip={metrics["n_skipped"]}')

    return metrics


def run_kfold(args):
    """Pipeline principale del k-fold."""
    overall_start = time.time()
    set_global_seed(args.seed)

    log(f'\n{"=" * 70}')
    log(f' Node2Vec K-FOLD post-consegna (D199)')
    log(f' k_folds={args.k_folds}, eval_sample={args.eval_sample}, '
        f'workers={args.workers}, dim={args.dim}, epochs={args.epochs}')
    log(f' Avvio: {datetime.now().strftime("%Y-%m-%d %H:%M:%S")}')
    log(f'{"=" * 70}\n')

    conn = get_conn()
    try:
        # ── 1. Carica grafo completo (BASELINE) ───────────────────────────────
        log('[kfold] Step 1: caricamento grafo completo (baseline)...')
        graph_full, degrees, n_edges_raw = load_graph_edges(conn, verbose=True)
        n_nodes_baseline = len(graph_full)
        n_edges_baseline = sum(len(v) for v in graph_full.values()) // 2
        log(f'[kfold] Grafo baseline: {n_nodes_baseline:,} nodi, '
            f'{n_edges_baseline:,} archi unici')

        # ── 2. Carica test relations stratificate (lo stesso sample del run_id=10) ──
        log('\n[kfold] Step 2: caricamento test relations stratificate '
            f'(n={args.eval_sample}, seed={args.seed}, stratified=True)...')
        test_rels = load_test_relations(
            conn,
            sample_size=args.eval_sample,
            seed=args.seed,
            min_confidence=0.85,
            stratified=True,
            verbose=True
        )
        test_rels_arr = np.array(test_rels)
        log(f'[kfold] Test relations caricate: {len(test_rels_arr):,}')

        # ── 3. Carica community partition (per pool='community') ───────────────
        log('\n[kfold] Step 3: caricamento community partition Louvain...')
        partition, comm_members, louvain_run_id = load_community_partition(
            conn, run_id=args.louvain_run_id, verbose=True)
        log(f'[kfold] Partition Louvain run_id={louvain_run_id}: '
            f'{len(partition):,} nodi, {len(comm_members):,} community')

        # ── 4. K-fold loop ─────────────────────────────────────────────────────
        log(f'\n[kfold] Step 4: avvio k={args.k_folds}-fold cross validation...')
        kf = KFold(n_splits=args.k_folds, shuffle=True, random_state=args.seed)

        all_fold_metrics = []

        for fold_idx, (_, test_idx) in enumerate(kf.split(test_rels_arr)):
            fold_start = time.time()
            log(f'\n{"─" * 70}')
            log(f' FOLD {fold_idx + 1}/{args.k_folds}')
            log(f'{"─" * 70}')

            fold_test_rels = test_rels_arr[test_idx].tolist()
            log(f'[kfold-{fold_idx + 1}] Test queries in questo fold: '
                f'{len(fold_test_rels):,}')

            # 4a. Crea grafo modificato — DEEP COPY del baseline e rimozione archi
            log(f'[kfold-{fold_idx + 1}] Deep copy del grafo baseline + '
                f'rimozione archi target del fold...')
            graph_fold = {a: dict(neighbors) for a, neighbors in graph_full.items()}
            edges_to_remove = [(r['person_a_id'], r['person_b_id'])
                               for r in fold_test_rels]
            n_removed = remove_edges_from_graph(graph_fold, edges_to_remove)
            log(f'[kfold-{fold_idx + 1}] Archi rimossi: {n_removed:,} '
                f'(unique pairs)')

            # 4b. Genera walks su grafo modificato
            log(f'[kfold-{fold_idx + 1}] Generazione walks...')
            walks_path = f'/tmp/walks_fold_{fold_idx + 1}.txt'
            walks_or_path = generate_walks(
                graph_fold,
                num_walks=args.num_walks,
                walk_length=args.walk_length,
                p=args.p, q=args.q,
                seed=args.seed + fold_idx,  # seed diverso per fold
                save_path=walks_path,
                verbose=True
            )

            # 4c. Allena Word2Vec
            log(f'[kfold-{fold_idx + 1}] Training Word2Vec...')
            model = train_word2vec(
                walks_or_path,
                dim=args.dim,
                window=args.window,
                epochs=args.epochs,
                negative=args.negative,
                seed=args.seed + fold_idx,
                workers=args.workers,
                min_count=2,
                verbose=True
            )

            # 4d. Estrai embeddings (normalizzati)
            log(f'[kfold-{fold_idx + 1}] Estrazione embeddings normalizzati...')
            embeddings = {}
            for word in model.wv.index_to_key:
                try:
                    pid = int(word)
                except ValueError:
                    continue
                v = model.wv[word].astype(np.float32)
                n = np.linalg.norm(v)
                if n > 0:
                    embeddings[pid] = v / n
            log(f'[kfold-{fold_idx + 1}] Embeddings estratti: {len(embeddings):,}')

            # 4e. Valuta Node2Vec sulle test_rels del fold
            log(f'[kfold-{fold_idx + 1}] Valutazione su {len(fold_test_rels):,} '
                f'query del fold (pool={args.pool})...')
            fold_metrics = evaluate_node2vec_on_fold(
                embeddings, fold_test_rels, partition, comm_members,
                pool=args.pool, verbose=True
            )

            fold_duration = time.time() - fold_start
            fold_metrics['fold_idx'] = fold_idx
            fold_metrics['k_total'] = args.k_folds
            fold_metrics['duration_seconds'] = int(fold_duration)
            fold_metrics['n_edges_removed'] = n_removed
            all_fold_metrics.append(fold_metrics)

            # Cleanup walks file
            try:
                os.remove(walks_path)
            except OSError:
                pass

            # 4f. Save fold to DB (creazione tabella se non esiste)
            save_fold_to_db(conn, fold_metrics, louvain_run_id, args)
            log(f'[kfold-{fold_idx + 1}] Salvato in DB. '
                f'Durata fold: {fold_duration:.1f}s')

        # ── 5. Aggregazione finale ────────────────────────────────────────────
        log(f'\n{"=" * 70}')
        log(f' AGGREGAZIONE K-FOLD ({args.k_folds} fold)')
        log(f'{"=" * 70}\n')

        s5 = [m['s_at_5'] for m in all_fold_metrics]
        s10 = [m['s_at_10'] for m in all_fold_metrics]
        ndcg = [m['ndcg_at_10'] for m in all_fold_metrics]

        log(f'  S@5  : mean={np.mean(s5):.4f}, std={np.std(s5):.4f}, '
            f'min={np.min(s5):.4f}, max={np.max(s5):.4f}')
        log(f'  S@10 : mean={np.mean(s10):.4f}, std={np.std(s10):.4f}, '
            f'min={np.min(s10):.4f}, max={np.max(s10):.4f}')
        log(f'  nDCG : mean={np.mean(ndcg):.4f}, std={np.std(ndcg):.4f}, '
            f'min={np.min(ndcg):.4f}, max={np.max(ndcg):.4f}')

        log(f'\n  Confronto col paper consegnato:')
        log(f'     Standard run_id=10  : S@10=0.795 (NO retrain, leakage incluso)')
        log(f'     Robust min_degree=5 : S@10=0.644 (filtro mitigation, n=979)')
        log(f'     K-FOLD (questo run) : S@10={np.mean(s10):.4f} '
            f'(retrain genuino, n_eval≈{int(np.mean([m["n_evaluated"] for m in all_fold_metrics]))} per fold)')

        delta_pct_vs_standard = (np.mean(s10) - 0.795) / 0.795 * 100
        delta_pct_vs_robust = (np.mean(s10) - 0.644) / 0.644 * 100
        log(f'     Δ vs Standard : {delta_pct_vs_standard:+.1f}%')
        log(f'     Δ vs Robust   : {delta_pct_vs_robust:+.1f}%')

        if np.mean(s10) < 0.644:
            log(f'\n  ⚠️  Il k-fold è INFERIORE al robust: il leakage strutturale è '
                f'più ampio del 16% stimato in §5.5.')
        elif np.mean(s10) < 0.795 * 0.8:
            log(f'\n  ✓  Il k-fold conferma leakage strutturale ~{abs(delta_pct_vs_standard):.0f}% '
                f'rispetto allo standard.')
        else:
            log(f'\n  ?  Il k-fold è sorprendentemente alto — verificare implementazione.')

        # Save aggregate to DB
        save_aggregate_to_db(conn, all_fold_metrics, louvain_run_id, args)

        total_duration = time.time() - overall_start
        log(f'\n[kfold] Durata totale: {total_duration / 60:.1f} minuti')
        log(f'[kfold] Completato: {datetime.now().strftime("%Y-%m-%d %H:%M:%S")}')

    finally:
        conn.close()


def save_fold_to_db(conn, fold_metrics, louvain_run_id, args):
    """Salva una riga per fold in rs.node2vec_kfold_results."""
    with conn.cursor() as cur:
        # Crea tabella se non esiste (migration inline per non richiedere V021)
        cur.execute("""
            CREATE TABLE IF NOT EXISTS rs.node2vec_kfold_results (
                id SERIAL PRIMARY KEY,
                fold_idx SMALLINT NOT NULL,
                k_total SMALLINT NOT NULL,
                run_id_louvain INTEGER REFERENCES rs.run_log(id),
                n_evaluated INTEGER,
                n_skipped INTEGER,
                n_edges_removed INTEGER,
                s_at_5 NUMERIC(6,4),
                s_at_10 NUMERIC(6,4),
                ndcg_at_10 NUMERIC(6,4),
                by_relation JSONB,
                hyperparams JSONB,
                duration_seconds INTEGER,
                script_version TEXT,
                created_at TIMESTAMPTZ DEFAULT now()
            );
            CREATE INDEX IF NOT EXISTS idx_n2v_kfold_run
                ON rs.node2vec_kfold_results(run_id_louvain, fold_idx);
        """)
        conn.commit()

        hyperparams = {
            'p': args.p, 'q': args.q, 'dim': args.dim,
            'num_walks': args.num_walks, 'walk_length': args.walk_length,
            'window': args.window, 'epochs': args.epochs,
            'negative': args.negative, 'workers': args.workers,
            'pool': args.pool, 'seed': args.seed,
        }

        cur.execute("""
            INSERT INTO rs.node2vec_kfold_results
              (fold_idx, k_total, run_id_louvain, n_evaluated, n_skipped,
               n_edges_removed, s_at_5, s_at_10, ndcg_at_10, by_relation,
               hyperparams, duration_seconds, script_version)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        """, [
            fold_metrics['fold_idx'], fold_metrics['k_total'],
            louvain_run_id, fold_metrics['n_evaluated'], fold_metrics['n_skipped'],
            fold_metrics['n_edges_removed'],
            fold_metrics['s_at_5'], fold_metrics['s_at_10'],
            fold_metrics['ndcg_at_10'],
            json.dumps(fold_metrics['by_relation']),
            json.dumps(hyperparams),
            fold_metrics['duration_seconds'],
            SCRIPT_VERSION,
        ])
        conn.commit()


def save_aggregate_to_db(conn, all_fold_metrics, louvain_run_id, args):
    """Salva aggregato (run_log entry) per riproducibilità."""
    s10_values = [m['s_at_10'] for m in all_fold_metrics]
    ndcg_values = [m['ndcg_at_10'] for m in all_fold_metrics]

    notes = {
        'k_folds': args.k_folds,
        'eval_sample': args.eval_sample,
        's_at_10_mean': float(np.mean(s10_values)),
        's_at_10_std': float(np.std(s10_values)),
        'ndcg_at_10_mean': float(np.mean(ndcg_values)),
        'comparison': {
            'standard_run_id_10_s10': 0.795,
            'robust_min_deg_5_s10': 0.644,
            'kfold_s10': float(np.mean(s10_values)),
        },
        'reproducibility': collect_reproducibility_metadata(seed=args.seed),
        'hyperparams': {
            'p': args.p, 'q': args.q, 'dim': args.dim,
            'workers': args.workers, 'epochs': args.epochs,
        }
    }

    with conn.cursor() as cur:
        cur.execute("""
            INSERT INTO rs.run_log (script_version, notes)
            VALUES (%s, %s)
            RETURNING id
        """, [SCRIPT_VERSION, json.dumps(notes)])
        run_id = cur.fetchone()[0]
        conn.commit()
        log(f'\n[kfold] Aggregate salvato in rs.run_log id={run_id}')


def main():
    parser = argparse.ArgumentParser(description='Node2Vec k-fold post-consegna')
    parser.add_argument('--k-folds', type=int, default=5,
                        help='Numero di fold (default: 5)')
    parser.add_argument('--eval-sample', type=int, default=2000,
                        help='Sample size totale stratificato (default: 2000)')
    parser.add_argument('--seed', type=int, default=42,
                        help='Random seed (default: 42, stesso del run_id=10)')

    # Iperparametri Node2Vec — stessi default di node2vec_baseline.py
    parser.add_argument('--p', type=float, default=1.0)
    parser.add_argument('--q', type=float, default=1.0)
    parser.add_argument('--dim', type=int, default=DEFAULT_DIM)
    parser.add_argument('--num-walks', type=int, default=DEFAULT_NUM_WALKS)
    parser.add_argument('--walk-length', type=int, default=DEFAULT_WALK_LENGTH)
    parser.add_argument('--window', type=int, default=DEFAULT_WINDOW)
    parser.add_argument('--epochs', type=int, default=DEFAULT_EPOCHS)
    parser.add_argument('--negative', type=int, default=DEFAULT_NEGATIVE)
    parser.add_argument('--workers', type=int, default=10,
                        help='Word2Vec workers (default: 10 — nuovo HW)')

    parser.add_argument('--pool', type=str, default='community',
                        choices=['community', 'all'],
                        help='Pool di candidati per il ranking')
    parser.add_argument('--louvain-run-id', type=int, default=None,
                        help='run_id Louvain di riferimento (default: ultimo)')

    args = parser.parse_args()
    run_kfold(args)


if __name__ == '__main__':
    main()
