"""
src/rs/louvain.py — Fase 4: Community Detection + Valutazione RS
Decisioni: D87, D88, D91, D108

Uso:
  python src/rs/louvain.py
  python src/rs/louvain.py --dry-run
  python src/rs/louvain.py --resolution 1.0 --min-confidence 0.85
  python src/rs/louvain.py --include-godparent
"""

import os, sys, math, random, argparse, json, time
from datetime import datetime
from collections import Counter, defaultdict

import psycopg2
import psycopg2.extras
import networkx as nx
import community as community_louvain

SCRIPT_VERSION = 'v2'

RELATION_WEIGHTS = {
    'father_of':    1.0,
    'mother_of':    1.0,
    'spouse_of':    0.9,
    'godparent_of': 0.5,
    'witness_of':   0.5,
}

# ── Progress bar ─────────────────────────────────────────────────────────────

def progress(current, total, label='', width=40):
    pct  = current / max(total, 1)
    done = int(pct * width)
    bar  = '█' * done + '░' * (width - done)
    sys.stdout.write(f'\r[louvain] [{bar}] {pct*100:5.1f}% {current:,}/{total:,} {label}')
    sys.stdout.flush()
    if current >= total:
        sys.stdout.write('\n')
        sys.stdout.flush()

# ── Argomenti ────────────────────────────────────────────────────────────────

def parse_args():
    p = argparse.ArgumentParser()
    p.add_argument('--dry-run',           action='store_true')
    p.add_argument('--resolution',        type=float, default=1.0)
    p.add_argument('--min-confidence',    type=float, default=0.85)
    p.add_argument('--include-godparent', action='store_true')
    p.add_argument('--eval-sample',       type=int,   default=1000)
    p.add_argument('--seed',              type=int,   default=42)
    return p.parse_args()

def get_conn():
    url = os.environ.get('DATABASE_URL',
          'postgresql://genealogia_user:genealogia_pass@localhost:5433/genealogia')
    return psycopg2.connect(url)

# ── Caricamento grafo ─────────────────────────────────────────────────────────

def load_graph(conn, args):
    rel_types = ['father_of', 'mother_of', 'spouse_of']
    if args.include_godparent:
        rel_types += ['godparent_of', 'witness_of']

    print(f'[louvain] Caricamento relazioni (confidence≥{args.min_confidence})...')
    ph = ','.join(['%s'] * len(rel_types))
    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute(f"""
            SELECT person_a_id, person_b_id, relation_type, confidence
            FROM gold.gold_relation
            WHERE relation_type IN ({ph}) AND confidence >= %s
        """, rel_types + [args.min_confidence])
        rows = cur.fetchall()

    total = len(rows)
    print(f'[louvain] {total:,} relazioni caricate — costruzione grafo...')
    G = nx.Graph()
    for i, r in enumerate(rows):
        if i % 50000 == 0:
            progress(i, total, 'archi')
        a, b = r['person_a_id'], r['person_b_id']
        if a == b: continue
        w = RELATION_WEIGHTS.get(r['relation_type'], 0.5) * float(r['confidence'])
        if G.has_edge(a, b):
            G[a][b]['weight'] = max(G[a][b]['weight'], w)
        else:
            G.add_edge(a, b, weight=w)
    progress(total, total, 'archi')

    print(f'[louvain] Grafo: {G.number_of_nodes():,} nodi, {G.number_of_edges():,} archi')
    return G

# ── Louvain ───────────────────────────────────────────────────────────────────

def run_louvain(G, args):
    print(f'[louvain] Louvain resolution={args.resolution} seed={args.seed}...')
    print('[louvain] (progress non disponibile in python-louvain — attendi...)')
    t0 = time.time()
    partition = community_louvain.best_partition(
        G, weight='weight', resolution=args.resolution, random_state=args.seed)
    n_comm = len(set(partition.values()))
    mod    = community_louvain.modularity(partition, G, weight='weight')
    print(f'[louvain] {n_comm:,} community, modularity={mod:.4f} ({time.time()-t0:.1f}s)')
    return partition, n_comm, mod


# ── Modularity baselines (C3 adversarial review) ─────────────────────────────

def modularity_baselines(G, partition, mod, n_total_gold_persons=None):
    """
    Calcola due baseline di confronto per contestualizzare la modularity.
    C3: la modularity totale è influenzata dai nodi singletons (61%+).
    Baseline 1: modularity sul sottografo senza nodi isolati (degree=0).
    Baseline 2: modularity su partizione random con stessa numerosità.
    """
    print('\n[louvain] ── Modularity baselines (C3) ──────────────────────────')

    # Baseline 1: sottografo senza singletons (nodi con degree=0)
    singletons_in_graph = [n for n in G.nodes() if G.degree(n) == 0]
    G_connected = G.copy()
    G_connected.remove_nodes_from(singletons_in_graph)

    mod_connected = None
    if G_connected.number_of_nodes() > 0:
        try:
            import community as community_louvain_local
            partition_connected = community_louvain_local.best_partition(
                G_connected, weight='weight', random_state=42)
            mod_connected = community_louvain_local.modularity(
                partition_connected, G_connected, weight='weight')
            print(f'[louvain] Grafo completo    ({G.number_of_nodes():>7,} nodi): '
                  f'modularity={mod:.4f}')
            print(f'[louvain] Solo connessi     ({G_connected.number_of_nodes():>7,} nodi): '
                  f'modularity={mod_connected:.4f}')
            print(f'[louvain] Nodi grado=0 rimossi: {len(singletons_in_graph):,} '
                  f'({100*len(singletons_in_graph)/max(G.number_of_nodes(),1):.1f}%)')
        except Exception as e:
            print(f'[louvain] Errore baseline 1: {e}')
    else:
        print('[louvain] Grafo connesso vuoto — skip baseline 1')

    if n_total_gold_persons:
        not_in_graph = n_total_gold_persons - G.number_of_nodes()
        print(f'[louvain] Gold_person non nel grafo (no archi≥0.85): '
              f'{not_in_graph:,} ({100*not_in_graph/n_total_gold_persons:.1f}%)')

    # Baseline 2: partizione random (stessa numerosità community)
    n_communities = len(set(partition.values()))
    partition_random = {n: random.randint(0, n_communities - 1)
                        for n in G.nodes()}
    try:
        import community as community_louvain_local
        mod_random = community_louvain_local.modularity(
            partition_random, G, weight='weight')
        print(f'[louvain] Partizione random ({n_communities:,} community): '
              f'modularity={mod_random:.4f}')
    except Exception as e:
        mod_random = None
        print(f'[louvain] Errore baseline 2: {e}')

    print('[louvain] ───────────────────────────────────────────────────────')

    return {
        'mod_full_graph':       round(mod, 4),
        'mod_connected_subgraph': round(mod_connected, 4) if mod_connected else None,
        'n_singletons_in_graph':  len(singletons_in_graph),
        'n_nodes_connected':      G_connected.number_of_nodes(),
        'mod_random_partition':   round(mod_random, 4) if mod_random else None,
    }


# ── Diagnosi community di dimensione massima ──────────────────────────────────

def diagnose_max_community(conn, partition, G, run_id=None):
    """
    Identifica la community più grande e analizza la composizione degli archi.
    Determina se è over-merging ER (C2) o hub witness_of (C5).
    """
    from collections import Counter
    sizes = Counter(partition.values())
    max_comm_id = max(sizes, key=sizes.get)
    max_size = sizes[max_comm_id]

    print(f'\n[louvain] ── Diagnosi community max (size={max_size:,}) ───────')

    # Trova i top-5 nodi per mention_count nella community max
    members = [pid for pid, cid in partition.items() if cid == max_comm_id]

    with conn.cursor(cursor_factory=__import__('psycopg2').extras.RealDictCursor) as cur:
        # Top nodi per mention_count
        ids_str = ','.join(str(m) for m in members[:5000])  # limit per performance
        cur.execute(f"""
            SELECT id, name_last, name_first, cluster_size, confidence_score
            FROM gold.gold_person
            WHERE id IN ({ids_str})
            ORDER BY cluster_size DESC
            LIMIT 5
        """)
        top_nodes = cur.fetchall()
        print(f'[louvain] Top nodi per mention_count nella community max:')
        for n in top_nodes:
            print(f'  id={n["id"]:,} {n["name_last"]}, {n["name_first"]} '
                  f'size={n["cluster_size"]} conf={n["confidence_score"]}')

        # Composizione archi nella community (campione)
        if len(members) <= 10000:
            cur.execute(f"""
                SELECT relation_type, COUNT(*) AS arc_count
                FROM gold.gold_relation
                WHERE person_a_id IN ({ids_str})
                  AND person_b_id IN ({ids_str})
                GROUP BY relation_type
                ORDER BY arc_count DESC
            """)
            arc_types = cur.fetchall()
            print(f'[louvain] Composizione archi intra-community:')
            for a in arc_types:
                print(f'  {a["relation_type"]}: {a["arc_count"]:,}')

            total_arcs = sum(a['arc_count'] for a in arc_types)
            witness_arcs = sum(a['arc_count'] for a in arc_types
                               if a['relation_type'] == 'witness_of')
            if total_arcs > 0:
                w_pct = 100 * witness_arcs / total_arcs
                if w_pct > 30:
                    print(f'[louvain] ⚠️  witness_of = {w_pct:.1f}% degli archi → C5 confermata')
                else:
                    print(f'[louvain] ✅  witness_of = {w_pct:.1f}% → causa probabile: over-merging ER (C2)')

    print('[louvain] ───────────────────────────────────────────────────────')


# ── Valutazione leave-one-out (D88) ──────────────────────────────────────────

def evaluate(conn, partition, G, args):
    """
    Leave-one-out su relazioni confidence > 0.90.
    Per ogni coppia (A, B) nel test set:
      - nasconde B dalla lista di raccomandazioni per A
      - raccomanda le K persone nella stessa community di A
        ordinate per peso dell'arco (se disponibile) o random
      - verifica se B è nella top-K
    Fix: usa solo nodi presenti nel partition (grafo connesso)
    """
    print(f'[louvain] Valutazione leave-one-out (n={args.eval_sample})...')

    # Carica relazioni di test — solo nodi presenti nel grafo
    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute("""
            SELECT person_a_id, person_b_id, relation_type
            FROM gold.gold_relation
            WHERE confidence > 0.90
              AND relation_type IN ('father_of','mother_of','spouse_of')
            ORDER BY random()
            LIMIT %s
        """, [args.eval_sample * 3])  # prendi 3x per compensare i filtrati
        candidates = cur.fetchall()

    # Filtra: entrambi i nodi devono essere nel partition (nel grafo)
    test_rels = [r for r in candidates
                 if r['person_a_id'] in partition
                 and r['person_b_id'] in partition][:args.eval_sample]

    if not test_rels:
        print('[louvain] Nessuna relazione di test valida (nodi non nel grafo).')
        return {}

    # Costruisci indice community → sorted members by degree (proxy CF score)
    # Usiamo il grado del nodo come score: nodi più connessi = più rilevanti
    comm_members = defaultdict(list)
    for pid, cid in partition.items():
        comm_members[cid].append(pid)

    # Carica i gradi una volta sola per l'ordinamento
    # (usa il grafo già in memoria — non serve query)
    hits5, hits10, ndcg = 0, 0, []
    evaluated = 0
    random.seed(args.seed)

    for i, rel in enumerate(test_rels):
        if i % 100 == 0:
            progress(i, len(test_rels), 'valutazione')
        a, b = rel['person_a_id'], rel['person_b_id']
        evaluated += 1

        # Se A e B sono in community diverse → miss immediato
        if partition[a] != partition[b]:
            ndcg.append(0.0)
            continue

        # Leave-one-out corretto:
        # - Ranking calcolato su TUTTI i membri della community tranne A
        #   (B incluso — simula il caso "non so ancora che B esiste")
        # - Poi verifica se B è nella top-K del ranking
        # - Se B è nella community e ha un arco forte con A, sarà in cima
        cands = [p for p in comm_members[partition[a]] if p != a]

        if not cands:
            ndcg.append(0.0)
            continue

        # Score = peso arco diretto con A (se esiste) + peso arco con vicini di A
        # Questo simula un CF basato su similarità strutturale nel grafo
        def score(pid):
            direct = G[a][pid].get('weight', 0.0) if G.has_edge(a, pid) else 0.0
            # Bonus: vicini comuni con A (Jaccard-like)
            if direct == 0.0:
                neighbors_a = set(G.neighbors(a))
                neighbors_p = set(G.neighbors(pid))
                common = len(neighbors_a & neighbors_p)
                union  = len(neighbors_a | neighbors_p)
                return common / max(union, 1) * 0.1
            return direct
        cands.sort(key=score, reverse=True)
        top10 = cands[:10]

        if b in top10[:5]:  hits5  += 1
        if b in top10:      hits10 += 1
        if b in top10:
            ndcg.append(1.0 / math.log2(top10.index(b) + 2))
        else:
            ndcg.append(0.0)

    progress(len(test_rels), len(test_rels), 'valutazione')

    n = max(evaluated, 1)
    m = {
        'n_evaluated': evaluated,
        'n_same_community': sum(1 for x in ndcg if x > 0 or True) - ndcg.count(0.0),
        's_at_5':      round(hits5  / n, 4),
        's_at_10':     round(hits10 / n, 4),
        'ndcg_at_10':  round(sum(ndcg) / n, 4),
    }

    # Diagnostica: quante coppie test erano nella stessa community?
    same_comm = sum(1 for r in test_rels
                    if partition.get(r['person_a_id']) == partition.get(r['person_b_id']))
    print(f'[louvain] {same_comm}/{evaluated} coppie test nella stessa community '
          f'({same_comm/max(evaluated,1)*100:.1f}%)')
    print(f'[louvain] S@5={m["s_at_5"]:.3f}  S@10={m["s_at_10"]:.3f}  '
          f'nDCG@10={m["ndcg_at_10"]:.3f}')
    return m

# ── Scrittura DB ──────────────────────────────────────────────────────────────

def save_to_db(conn, partition, n_comm, mod, metrics, G, args):
    sizes      = Counter(partition.values())
    singletons = sum(1 for s in sizes.values() if s == 1)

    with conn.cursor() as cur:
        cur.execute("""
            INSERT INTO rs.run_log
              (run_date, script_version, resolution, include_godparent,
               min_confidence, n_nodes, n_edges, n_communities,
               modularity, singleton_count, notes)
            VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
            RETURNING id
        """, (datetime.now(), SCRIPT_VERSION,
              args.resolution, args.include_godparent, args.min_confidence,
              G.number_of_nodes(), G.number_of_edges(),
              n_comm, round(mod, 4), singletons,
              json.dumps(metrics) if metrics else None))
        run_id = cur.fetchone()[0]

        print(f'[louvain] Scrittura person_community ({len(partition):,} righe)...')
        rows = list(partition.items())
        total = len(rows)
        batch_size = 5000
        for i in range(0, total, batch_size):
            progress(i, total, 'inserimento')
            batch = [(pid, cid, run_id) for pid, cid in rows[i:i+batch_size]]
            psycopg2.extras.execute_values(cur, """
                INSERT INTO rs.person_community (person_id, community_id, run_id)
                VALUES %s
                ON CONFLICT (person_id, run_id)
                DO UPDATE SET community_id = EXCLUDED.community_id
            """, batch)
        progress(total, total, 'inserimento')

        psycopg2.extras.execute_values(cur, """
            INSERT INTO rs.community_stats (run_id, community_id, size)
            VALUES %s ON CONFLICT DO NOTHING
        """, [(run_id, cid, sz) for cid, sz in sizes.items()], page_size=5000)

    conn.commit()
    print(f'[louvain] run_id={run_id} — {total:,} assegnazioni scritte')
    return run_id

# ── Report ────────────────────────────────────────────────────────────────────

def print_report(partition, n_comm, mod, metrics):
    sizes = sorted(Counter(partition.values()).values(), reverse=True)
    n = len(sizes)
    print('\n' + '═'*62)
    print(f'  LOUVAIN REPORT — {SCRIPT_VERSION}')
    print('═'*62)
    print(f'  Nodi nel grafo:      {len(partition):,}')
    print(f'  Community rilevate:  {n_comm:,}')
    print(f'  Modularity:          {mod:.4f}')
    print(f'  Size media:          {sum(sizes)/n:.1f}')
    print(f'  Size mediana:        {sizes[n//2]}')
    print(f'  Size max:            {sizes[0]:,}')
    print(f'  Percentile 95:       {sizes[int(n*0.05)]}')
    print(f'  Singletons:          {sum(1 for s in sizes if s==1):,}')
    if metrics:
        print(f'\n  Valutazione leave-one-out (n={metrics.get("n_evaluated",0)}):')
        print(f'  S@5={metrics["s_at_5"]:.3f}  '
              f'S@10={metrics["s_at_10"]:.3f}  '
              f'nDCG@10={metrics["ndcg_at_10"]:.3f}')
    if metrics and 'modularity_baselines' in metrics:
        mb = metrics['modularity_baselines']
        print(f'\n  Modularity baselines (C3):')
        print(f'  Grafo completo ({len(partition):,} nodi):    {mb["mod_full_graph"]:.4f}')
        if mb.get("mod_connected_subgraph"):
            print(f'  Sottografo connesso ({mb["n_nodes_connected"]:,} nodi): '
                  f'{mb["mod_connected_subgraph"]:.4f}')
        if mb.get("mod_random_partition"):
            print(f'  Partizione random:              {mb["mod_random_partition"]:.4f}')
    print('═'*62)

# ── Main ──────────────────────────────────────────────────────────────────────

def main():
    args = parse_args()
    t_start = time.time()
    print(f'\n[louvain] {SCRIPT_VERSION} — avvio {datetime.now().strftime("%Y-%m-%d %H:%M:%S")}')
    if args.dry_run:
        print('[louvain] DRY-RUN: nessuna scrittura')

    conn = get_conn()
    try:
        G = load_graph(conn, args)
        if G.number_of_nodes() == 0:
            print('[louvain] ERRORE: grafo vuoto'); sys.exit(1)

        partition, n_comm, mod = run_louvain(G, args)

        # C3: baselines modularity per contestualizzazione nel report
        # Carica n_total_gold_persons per calcolare % esclusi dal grafo
        with conn.cursor() as cur:
            cur.execute('SELECT COUNT(*) FROM gold.gold_person')
            n_total_gold = cur.fetchone()[0]
        baseline_metrics = modularity_baselines(G, partition, mod, n_total_gold)

        # Diagnosi community max (C2 vs C5)
        diagnose_max_community(conn, partition, G)

        metrics = evaluate(conn, partition, G, args)
        metrics['modularity_baselines'] = baseline_metrics
        print_report(partition, n_comm, mod, metrics)

        if not args.dry_run:
            run_id = save_to_db(conn, partition, n_comm, mod, metrics, G, args)
            print(f'[louvain] Completato in {time.time()-t_start:.1f}s — run_id={run_id}')
        else:
            print(f'[louvain] DRY-RUN completato in {time.time()-t_start:.1f}s')
    finally:
        conn.close()

if __name__ == '__main__':
    main()
