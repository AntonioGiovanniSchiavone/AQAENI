"""
src/rs/node2vec_baseline.py — Fase 6, A1 (D180, D189)

Genera embedding Node2Vec (Grover & Leskovec, KDD 2016) sul grafo gold.gold_relation
e li salva in rs.person_embedding (V019). Gli embedding sono poi usati come feature
per l'algoritmo "Node2Vec" di recommender.py (D189): ranking via cosine similarity.

D184 scoperta 1+6: usa lo stesso grafo del recommender (min_confidence=0.70,
include godparent_of) via graph_loader.load_graph_edges. Garantisce parità di
confronto con AA, CN, Louvain, ecc.

D180 architecture: questo script NON è un community detector — è un GENERATORE DI
FEATURE. Salva embedding etichettati con il run_id Louvain di base (cioè il grafo
da cui sono stati estratti). Il recommender.py legge gli embedding e calcola
similarità coseno per il ranking.

D189 calibration: prima passata con default Grover-Leskovec (p=1, q=1, 128-dim,
10 walks/nodo, 80 step/walk). Iperparametri salvati in rs.person_embedding.hyperparams
per riproducibilità e per future ablation.

Uso:
  # Dry-run con sample piccolo per testare il codice
  python src/rs/node2vec_baseline.py --dry-run --sample-nodes 1000

  # Run completo (~1h CPU)
  python src/rs/node2vec_baseline.py --run-id <LOUVAIN_RUN_ID>

  # Iperparametri custom (per ablation futura)
  python src/rs/node2vec_baseline.py --p 0.25 --q 4 --dim 128

Decisioni: D180, D184, D189
"""

import os, sys, time, argparse, random, json
from datetime import datetime

# D192: forziamo unbuffered output. In container Docker senza tty, Python
# bufferizza stdout in chunk di 8KB — i log appaiono "a blocchi" e sembra
# che lo script sia bloccato. Riconfiguriamo per flush immediato.
try:
    sys.stdout.reconfigure(line_buffering=True)
    sys.stderr.reconfigure(line_buffering=True)
except AttributeError:
    pass  # Python < 3.7

import numpy as np
import psycopg2
from psycopg2.extras import execute_values

# Import del modulo condiviso (D184)
try:
    from graph_loader import (
        load_graph_edges, get_conn, set_global_seed,
        collect_reproducibility_metadata,
    )
except ImportError:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from graph_loader import (
        load_graph_edges, get_conn, set_global_seed,
        collect_reproducibility_metadata,
    )


SCRIPT_VERSION = 'node2vec-v1'
DEFAULT_DIM = 128
DEFAULT_NUM_WALKS = 10
DEFAULT_WALK_LENGTH = 80
DEFAULT_WINDOW = 10
DEFAULT_EPOCHS = 5
DEFAULT_NEGATIVE = 10


# ── Logging helper (D192) ─────────────────────────────────────────────────────
# Docker non sempre flusha stdout senza tty: forziamo flush a ogni print
# perché altrimenti i log appaiono "a blocchi" e sembra che lo script sia bloccato.
def log(msg, end='\n'):
    print(msg, end=end, flush=True)


# ── Callback Word2Vec per progress per epoch (D192) ───────────────────────────
# Gensim non stampa progress per epoch di default. Senza, il training di
# 30-50 minuti sembra completamente incantato. Questa callback stampa
# inizio/fine di ogni epoch con timing, così sappiamo che sta lavorando.
def _make_w2v_callback():
    """Factory per callback Word2Vec con state mantenuto tra epoch."""
    try:
        from gensim.models.callbacks import CallbackAny2Vec
    except ImportError:
        return None

    state = {'epoch': 0, 'epoch_start': None, 'training_start': time.time()}

    class EpochLogger(CallbackAny2Vec):
        def on_train_begin(self, model):
            log(f'[node2vec] Word2Vec: training iniziato '
                f'(vocab_size={len(model.wv):,}, dim={model.vector_size})')

        def on_epoch_begin(self, model):
            state['epoch'] += 1
            state['epoch_start'] = time.time()
            log(f'[node2vec] Word2Vec: epoch {state["epoch"]} iniziata...')

        def on_epoch_end(self, model):
            epoch_elapsed = time.time() - state['epoch_start']
            total_elapsed = time.time() - state['training_start']
            log(f'[node2vec] Word2Vec: epoch {state["epoch"]} completata '
                f'in {epoch_elapsed:.1f}s (totale {total_elapsed:.1f}s)')

        def on_train_end(self, model):
            total = time.time() - state['training_start']
            log(f'[node2vec] Word2Vec: training totale {total:.1f}s')

    return EpochLogger()


# ── Argomenti ─────────────────────────────────────────────────────────────────

def parse_args():
    p = argparse.ArgumentParser(
        description='Genera Node2Vec embeddings sul grafo gold_relation (A1, Fase 6)'
    )
    p.add_argument('--dry-run', action='store_true',
                   help='Non scrive embedding nel DB (solo log+timing)')
    p.add_argument('--sample-nodes', type=int, default=None,
                   help='Limita walks ai primi N nodi (per dry-run veloce)')
    p.add_argument('--run-id', type=int, default=None,
                   help='ID run Louvain di riferimento (default: ultimo)')
    p.add_argument('--seed', type=int,
                   default=int(os.environ.get('AQAENI_SEED', 42)),
                   help='Random seed')
    p.add_argument('--min-confidence', type=float, default=0.70,
                   help='Soglia confidence per il grafo (D184: 0.70)')
    # Iperparametri Node2Vec
    p.add_argument('--p', type=float, default=1.0,
                   help='Return parameter (default: 1.0). p<1 = BFS-like, p>1 = DFS-like')
    p.add_argument('--q', type=float, default=1.0,
                   help='In-out parameter (default: 1.0). q<1 = DFS-like, q>1 = BFS-like')
    p.add_argument('--dim', type=int, default=DEFAULT_DIM,
                   help=f'Dimensione embedding (default: {DEFAULT_DIM})')
    p.add_argument('--num-walks', type=int, default=DEFAULT_NUM_WALKS,
                   help=f'Walks per nodo (default: {DEFAULT_NUM_WALKS})')
    p.add_argument('--walk-length', type=int, default=DEFAULT_WALK_LENGTH,
                   help=f'Lunghezza walk (default: {DEFAULT_WALK_LENGTH})')
    p.add_argument('--window', type=int, default=DEFAULT_WINDOW,
                   help=f'Window Word2Vec (default: {DEFAULT_WINDOW})')
    p.add_argument('--epochs', type=int, default=DEFAULT_EPOCHS,
                   help=f'Epochs Word2Vec (default: {DEFAULT_EPOCHS})')
    p.add_argument('--algo-version', type=str, default=SCRIPT_VERSION,
                   help='Etichetta versione (default: node2vec-v1)')
    # D190: gestione memoria
    p.add_argument('--workers', type=int, default=4,
                   help='Word2Vec workers (default: 4 con corpus_file API D193 — '
                        'parallelismo C-level senza GIL. Riduci a 2 solo se hai '
                        'problemi di RAM)')
    p.add_argument('--min-count', type=int, default=2,
                   help='Word2Vec min_count (default: 2 — esclude nodi visti '
                        'una sola volta nei walks, riduce vocab di ~10-20%)')
    p.add_argument('--save-walks', type=str, default=None,
                   help='Salva i walks generati su file (utile se Word2Vec crasha, '
                        'evita di rigenerare walks al re-run)')
    p.add_argument('--load-walks', type=str, default=None,
                   help='Carica walks pre-generati da file invece di generarli')
    return p.parse_args()


# ── Random walks biased (Grover-Leskovec) ────────────────────────────────────

def biased_walk_step(graph, current, prev, p, q, rng):
    """
    Esegue uno step di random walk con bias secondo Grover-Leskovec (KDD 2016).

    P(next | current, prev) ∝ peso_arco × alpha_pq(prev, next):
      - alpha = 1/p   se next == prev (return)
      - alpha = 1     se next è vicino di prev (BFS-like)
      - alpha = 1/q   altrimenti (DFS-like)

    Args:
        graph: dict adjacency pesato
        current: nodo corrente
        prev: nodo precedente (None se primo step)
        p, q: parametri Grover-Leskovec
        rng: random.Random

    Returns:
        Prossimo nodo, oppure None se il vicinato è vuoto.
    """
    if current not in graph:
        return None
    neighbors = graph[current]
    if not neighbors:
        return None

    if prev is None:
        # Primo step: campionamento pesato uniforme dai vicini
        nodes = list(neighbors.keys())
        weights = [neighbors[n] for n in nodes]
        return rng.choices(nodes, weights=weights, k=1)[0]

    # Bias secondo Grover-Leskovec
    prev_neighbors = graph.get(prev, {})
    nodes = list(neighbors.keys())
    weights = []
    for n in nodes:
        w_edge = neighbors[n]
        if n == prev:
            alpha = 1.0 / p
        elif n in prev_neighbors:
            alpha = 1.0
        else:
            alpha = 1.0 / q
        weights.append(w_edge * alpha)

    return rng.choices(nodes, weights=weights, k=1)[0]


def generate_walks(graph, num_walks, walk_length, p, q, seed, sample_nodes=None,
                   verbose=True, save_path=None):
    """
    Genera random walks per il training Word2Vec.

    D191: se save_path è specificato, scrive i walks direttamente su file
    SENZA mai tenerli tutti in RAM. Questo è critico per grafi grandi:
    5.45M walks × 80 step × ~30 byte (int Python) ≈ 13 GB solo per i walks.
    Streaming write porta picco RAM a <500 MB.

    Args:
        save_path: se non None, scrive walks su file e ritorna il path.
                   Altrimenti accumula in memoria e ritorna list[list[int]].

    Returns:
        Se save_path: il path stesso (i walks sono sul disco).
        Altrimenti: list[list[int]] (modalità in-memory, OK per grafi piccoli).
    """
    if verbose:
        mode = f'streaming → {save_path}' if save_path else 'in-memory'
        log(f'[node2vec] Generazione walks: num_walks={num_walks}, '
              f'walk_length={walk_length}, p={p}, q={q}, mode={mode}')

    rng = random.Random(seed)
    nodes = list(graph.keys())
    if sample_nodes is not None and sample_nodes < len(nodes):
        rng.shuffle(nodes)
        nodes = nodes[:sample_nodes]
        if verbose:
            log(f'[node2vec] Sample-nodes attivo: {len(nodes):,} nodi (subset)')

    n_nodes = len(nodes)
    n_walks_total = num_walks * n_nodes

    # D191: due modalità — file streaming (default per grandi grafi) o in-memory
    f_out = open(save_path, 'w', encoding='utf-8') if save_path else None
    walks = [] if not save_path else None

    t0 = time.time()
    walks_written = 0
    try:
        for walk_iter in range(num_walks):
            rng.shuffle(nodes)
            for i, start in enumerate(nodes):
                walk = [start]
                current = start
                prev = None
                for _ in range(walk_length - 1):
                    next_node = biased_walk_step(graph, current, prev, p, q, rng)
                    if next_node is None:
                        break
                    walk.append(next_node)
                    prev = current
                    current = next_node

                if f_out is not None:
                    # D191: scrittura streaming, walk può essere garbage-collected subito
                    f_out.write(' '.join(str(n) for n in walk) + '\n')
                else:
                    walks.append(walk)
                walks_written += 1

                if verbose and walks_written % 50000 == 0:
                    elapsed = time.time() - t0
                    rate = walks_written / max(elapsed, 0.001)
                    eta = (n_walks_total - walks_written) / max(rate, 1)
                    pct = 100.0 * walks_written / n_walks_total
                    log(f'[node2vec]   walks {walks_written:,}/{n_walks_total:,} '
                        f'({pct:.1f}%) {rate:.0f}/s ETA={int(eta)}s')
    finally:
        if f_out is not None:
            f_out.close()

    elapsed = time.time() - t0
    if verbose:
        log(f'[node2vec] Walks generati: {walks_written:,} in {elapsed:.1f}s')
        if save_path:
            size_mb = os.path.getsize(save_path) / 1024**2
            log(f'[node2vec] File walks: {save_path} ({size_mb:.1f} MB)')

    return save_path if save_path else walks


# ── Iteratore streaming per Word2Vec da file (D191) ──────────────────────────

class WalkFileIterator:
    """
    D191: iteratore che legge un file di walks lazy, una riga per volta.
    Word2Vec chiama il metodo __iter__ multiple volte (una per epoch),
    quindi riapriamo il file ogni volta. Picco RAM per Word2Vec: solo il
    vocab dict + matrici embedding, NON tutti i walks insieme.
    """
    def __init__(self, path):
        self.path = path

    def __iter__(self):
        with open(self.path, 'r', encoding='utf-8') as f:
            for line in f:
                yield line.strip().split()


# ── Save/Load walks (D190) ────────────────────────────────────────────────────

def save_walks_to_file(walks, path, verbose=True):
    """D190: salva walks su file (uno per riga, token separati da spazio)."""
    if verbose:
        log(f'[node2vec] Salvataggio walks su {path}...')
    t0 = time.time()
    with open(path, 'w', encoding='utf-8') as f:
        for walk in walks:
            f.write(' '.join(str(n) for n in walk) + '\n')
    elapsed = time.time() - t0
    if verbose:
        size_mb = os.path.getsize(path) / 1024**2
        log(f'[node2vec] Walks salvati: {len(walks):,} righe, '
              f'{size_mb:.1f} MB in {elapsed:.1f}s')


def load_walks_from_file(path, verbose=True):
    """D190: carica walks da file."""
    if verbose:
        log(f'[node2vec] Caricamento walks da {path}...')
    t0 = time.time()
    walks = []
    with open(path, 'r', encoding='utf-8') as f:
        for line in f:
            walks.append([int(t) for t in line.strip().split()])
    elapsed = time.time() - t0
    if verbose:
        log(f'[node2vec] Walks caricati: {len(walks):,} righe in {elapsed:.1f}s')
    return walks


# ── Training Word2Vec ─────────────────────────────────────────────────────────

def train_word2vec(walks_or_path, dim, window, epochs, negative, seed,
                   workers=2, min_count=2, verbose=True):
    """
    Allena Word2Vec skip-gram sui walks.

    D190: parametri ridotti per memoria (workers=2, min_count=2).
    D191: walks_or_path può essere:
        - list[list[int]]: vecchio comportamento (in-memory, OK per grafi piccoli)
        - str (path): streaming dal file via WalkFileIterator (per grafi grandi)

    Returns:
        gensim.models.Word2Vec
    """
    try:
        from gensim.models import Word2Vec
    except ImportError as e:
        log(f'[node2vec] ERRORE: gensim non installato. requirements-rs.txt deve avere gensim==4.3.2')
        raise

    if verbose:
        log(f'[node2vec] Training Word2Vec: dim={dim}, window={window}, '
              f'epochs={epochs}, negative={negative}, '
              f'workers={workers}, min_count={min_count}')

    # D191/D193: streaming vs in-memory
    # IMPORTANTE D193: gensim Word2Vec ha due API per i dati:
    #   (a) sentences=iterator → SERIALIZZATO da GIL, lento con file su disco
    #   (b) corpus_file=path → PARALLELIZZATO C-level, scala con workers
    # Per 545k vocab × 5 epoch su 4 workers, (b) è 5-10× più veloce di (a).
    # Default per file: corpus_file. Default per lista: sentences.
    use_corpus_file = isinstance(walks_or_path, str)
    sentences = None
    corpus_file = None

    if use_corpus_file:
        # Path file → corpus_file API (parallelizzato)
        if verbose:
            size_mb = os.path.getsize(walks_or_path) / 1024**2
            log(f'[node2vec] corpus_file mode: {walks_or_path} ({size_mb:.1f} MB), '
                f'workers={workers} (parallelismo C-level)')
        corpus_file = walks_or_path
    else:
        # Lista in memoria (grafi piccoli)
        sentences = [[str(node) for node in walk] for walk in walks_or_path]
        del walks_or_path
        import gc
        gc.collect()

    t0 = time.time()
    callback = _make_w2v_callback()
    callbacks = [callback] if callback is not None else []

    log(f'[node2vec] Word2Vec: avvio training (potrebbero passare 30-60s '
        f'prima che la prima epoch parta — costruzione vocab in corso)...')

    # D193: kwargs condizionali per supportare sia corpus_file sia sentences
    w2v_kwargs = dict(
        vector_size=dim,
        window=window,
        min_count=min_count,
        sg=1,                   # skip-gram
        workers=workers,
        epochs=epochs,
        negative=negative,
        seed=seed,
        compute_loss=False,
        callbacks=callbacks,
    )
    if use_corpus_file:
        w2v_kwargs['corpus_file'] = corpus_file
    else:
        w2v_kwargs['sentences'] = sentences

    model = Word2Vec(**w2v_kwargs)
    elapsed = time.time() - t0

    if verbose:
        log(f'[node2vec] Word2Vec training: {elapsed:.1f}s, '
              f'vocab_size={len(model.wv):,}')

    return model


# ── Salvataggio in DB ─────────────────────────────────────────────────────────

def save_embeddings(conn, model, run_id, algo_version, hyperparams, dim,
                    dry_run=False, verbose=True):
    """
    Salva gli embedding in rs.person_embedding.

    L'algoritmo idempotente: prima rimuove eventuali embedding precedenti
    con lo stesso (run_id, algo_version), poi inserisce in batch.
    """
    if dry_run:
        if verbose:
            log(f'[node2vec] DRY-RUN: skip salvataggio ({len(model.wv):,} embeddings)')
        return 0

    with conn.cursor() as cur:
        # Idempotenza: cancella eventuali embedding precedenti per lo stesso run+algo
        cur.execute("""
            DELETE FROM rs.person_embedding
            WHERE run_id = %s AND algo_version = %s
        """, [run_id, algo_version])
        deleted = cur.rowcount
        if deleted > 0 and verbose:
            log(f'[node2vec] Cancellati {deleted:,} embedding precedenti '
                  f'(run_id={run_id}, algo_version={algo_version})')

        # Insert in batch
        log(f'[node2vec] Preparazione righe per INSERT...')
        rows = []
        hp_json = json.dumps(hyperparams)
        n_total = len(model.wv.key_to_index)
        for idx, token in enumerate(model.wv.key_to_index):
            try:
                pid = int(token)
            except ValueError:
                continue
            vec = model.wv[token].astype(float).tolist()
            rows.append((pid, run_id, vec, dim, algo_version, hp_json))
            if (idx + 1) % 100000 == 0:
                log(f'[node2vec]   preparate {idx+1:,}/{n_total:,} righe')

        log(f'[node2vec] Insert batch a chunk: {len(rows):,} embedding totali...')

        # D192: chunked insert per progress visibile
        # 545k embedding × 128 floats × 8 byte = 558 MB di payload — troppo
        # per un singolo INSERT. Lo spezziamo in chunk di 10k per avere
        # progress ogni ~10s e robustezza a errori.
        CHUNK_SIZE = 10000
        for start in range(0, len(rows), CHUNK_SIZE):
            chunk = rows[start:start + CHUNK_SIZE]
            execute_values(cur, """
                INSERT INTO rs.person_embedding
                  (person_id, run_id, vec, embedding_dim, algo_version, hyperparams)
                VALUES %s
            """, chunk, template="(%s, %s, %s, %s, %s, %s::jsonb)")
            done = min(start + CHUNK_SIZE, len(rows))
            log(f'[node2vec]   inserite {done:,}/{len(rows):,}')

    conn.commit()
    if verbose:
        log(f'[node2vec] Salvataggio completato: {len(rows):,} embeddings')
    return len(rows)


# ── Main ──────────────────────────────────────────────────────────────────────

def main():
    args = parse_args()
    set_global_seed(args.seed)

    print(f'\n[node2vec] Avvio {SCRIPT_VERSION} — '
          f'{datetime.now().strftime("%Y-%m-%d %H:%M:%S")}')
    log(f'[node2vec] Seed={args.seed} (env AQAENI_SEED override)')
    log(f'[node2vec] Iperparametri: p={args.p}, q={args.q}, dim={args.dim}, '
          f'walks/node={args.num_walks}, walk_len={args.walk_length}, '
          f'window={args.window}, epochs={args.epochs}')
    if args.dry_run:
        log('[node2vec] DRY-RUN: non salva embedding nel DB')

    conn = get_conn()
    try:
        # ── Caricamento grafo (D184: graph_loader centralizzato) ─────────────
        graph, degrees, _ = load_graph_edges(
            conn, min_confidence=args.min_confidence)

        # ── Risoluzione run_id Louvain di riferimento ────────────────────────
        if args.run_id is not None:
            run_id = args.run_id
            log(f'[node2vec] Run Louvain di riferimento: run_id={run_id} (CLI)')
        else:
            with conn.cursor() as cur:
                cur.execute("""
                    SELECT MAX(id) FROM rs.run_log
                    WHERE script_version NOT LIKE 'recommender%'
                      AND script_version NOT LIKE 'node2vec%'
                      AND script_version NOT LIKE 'baselines%'
                """)
                row = cur.fetchone()
                if row is None or row[0] is None:
                    raise RuntimeError(
                        '[node2vec] Nessun run Louvain trovato in rs.run_log. '
                        'Eseguire prima louvain.py o passare --run-id.'
                    )
                run_id = row[0]
                log(f'[node2vec] Run Louvain di riferimento: run_id={run_id} '
                      f'(ultimo trovato in rs.run_log)')

        # ── Generazione o caricamento walks (D191: streaming default) ────────
        # D191: per evitare OOM, generiamo walks DIRETTAMENTE su file. Il file
        # è poi letto in streaming da Word2Vec. Picco RAM: <500 MB invece di ~13 GB.
        if args.load_walks:
            # Caso speciale: walks già esistenti su disco, salta generazione
            walks_path = args.load_walks
            log(f'[node2vec] Modalità --load-walks: salto generazione, uso {walks_path}')
            if not os.path.exists(walks_path):
                raise FileNotFoundError(f'File walks non trovato: {walks_path}')
            size_mb = os.path.getsize(walks_path) / 1024**2
            log(f'[node2vec] File walks esistente: {size_mb:.1f} MB')
        else:
            # D191: scriviamo SEMPRE i walks su file (anche senza --save-walks
            # esplicito). Se l'utente non ha specificato un path, usiamo
            # un file temporaneo. Costo: ~3-4 GB su disco; beneficio: niente OOM.
            walks_path = args.save_walks or '/tmp/n2v_walks_tmp.txt'
            generate_walks(
                graph, args.num_walks, args.walk_length, args.p, args.q,
                args.seed, sample_nodes=args.sample_nodes,
                save_path=walks_path,    # D191: streaming
            )

        # D190+D191: free graph dopo aver generato i walks
        del graph
        del degrees
        import gc
        gc.collect()
        log(f'[node2vec] Memoria pre-Word2Vec: graph deallocato. '
              f'Word2Vec leggerà walks in streaming da {walks_path}')

        # ── Training Word2Vec (D191: streaming) ──────────────────────────────
        model = train_word2vec(
            walks_path,  # D191: passiamo il path, non la lista
            args.dim, args.window, args.epochs,
            DEFAULT_NEGATIVE, args.seed,
            workers=args.workers, min_count=args.min_count,
        )

        # ── Salvataggio nel DB ───────────────────────────────────────────────
        hyperparams = {
            'p': args.p,
            'q': args.q,
            'dim': args.dim,
            'num_walks': args.num_walks,
            'walk_length': args.walk_length,
            'window': args.window,
            'epochs': args.epochs,
            'negative': DEFAULT_NEGATIVE,
            'seed': args.seed,
            'min_confidence': args.min_confidence,
            'sample_nodes': args.sample_nodes,
            'reproducibility': collect_reproducibility_metadata(seed=args.seed),
        }
        n_saved = save_embeddings(
            conn, model, run_id, args.algo_version, hyperparams, args.dim,
            dry_run=args.dry_run,
        )

        # ── Sanity check rapido ──────────────────────────────────────────────
        # Stampa similarità di un caso noto (Domenica Schiavone D185, ID=8965)
        # per verifica manuale dell'embedding
        print('\n[node2vec] Sanity check: top-5 simili a Domenica Schiavone '
              '(ID=8965, atteso: parenti acquisiti via marito Giovanni Suraci)')
        try:
            target_id = '8965'
            if target_id in model.wv:
                similar = model.wv.most_similar(target_id, topn=5)
                with conn.cursor() as cur:
                    ids = [int(s[0]) for s in similar]
                    cur.execute("""
                        SELECT id, name_first, name_last
                        FROM gold.gold_person
                        WHERE id = ANY(%s)
                    """, [ids])
                    name_lookup = {r[0]: (r[1], r[2]) for r in cur.fetchall()}
                for sid_str, score in similar:
                    sid = int(sid_str)
                    nf, nl = name_lookup.get(sid, ('?', '?'))
                    print(f'   ID={sid:>7d}  {nf} {nl}  (cos={score:.4f})')
            else:
                print(f'   ID 8965 non presente negli embedding (forse fuori sample)')
        except Exception as e:
            print(f'   Sanity check fallito (non bloccante): {e}')

        print(f'\n[node2vec] Completato. Embedding salvati: {n_saved:,}')
        log(f'[node2vec] Ora puoi rilanciare recommender.py per integrare '
              f'l\'algoritmo Node2Vec nella valutazione.')

    finally:
        conn.close()


if __name__ == '__main__':
    main()
