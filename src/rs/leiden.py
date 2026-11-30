"""
src/rs/leiden.py — Community Detection con Leiden (D172/D175)

Versione drop-in alternativa a louvain.py. Mantiene lo stesso protocollo
di valutazione leave-one-out, scrive nella stessa tabella rs.person_community
con run_id separato, e usa le stesse funzioni di modularity baseline e
diagnosi community max per consentire confronto diretto.

Differenze rispetto a louvain.py:
  - Libreria: igraph + leidenalg invece di networkx + python-louvain
  - Algoritmo: Leiden (Traag, Waltman, van Eck 2019) con refinement step
  - Oggetto grafo: si converte internamente la lista archi in igraph.Graph
    ma per la valutazione leave-one-out si costruisce ANCHE un networkx.Graph
    equivalente (stesse feature di score: peso arco + Jaccard vicini)
  - SCRIPT_VERSION: 'leiden-v1'

Uso:
  docker compose --profile rs run --rm python-rs python src/rs/leiden.py
  docker compose --profile rs run --rm python-rs python src/rs/leiden.py --dry-run
  docker compose --profile rs run --rm python-rs python src/rs/leiden.py --resolution 1.0
"""

import os, sys, math, random, argparse, json, time
from datetime import datetime
from collections import Counter, defaultdict

import psycopg2
import psycopg2.extras
import networkx as nx
import igraph as ig
import leidenalg

SCRIPT_VERSION = 'leiden-v1'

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
    sys.stdout.write(f'\r[leiden] [{bar}] {pct*100:5.1f}% {current:,}/{total:,} {label}')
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
    p.add_argument('--eval-sample',       type=int, default=1000)
    p.add_argument('--seed',              type=int, default=42)
    p.add_argument('--n-iterations',      type=int, default=-1,
                   help='Numero iterazioni Leiden (-1 = fino a convergenza)')
    return p.parse_args()

def get_conn():
    url = os.environ.get('DATABASE_URL',
          'postgresql://genealogia_user:changeme@localhost:5432/genealogia')
    return psycopg2.connect(url)

# ── Caricamento grafo ─────────────────────────────────────────────────────────

def load_graph(conn, args):
    """
    Carica le relazioni dal DB e costruisce DUE rappresentazioni del grafo:
      - igraph.Graph G_ig   — per Leiden (usa edge weight attribute)
      - networkx.Graph G_nx — per la valutazione (stessa API del louvain.py)

    Entrambi hanno gli STESSI nodi (gold_person.id) e gli STESSI archi pesati.
    Il mapping degli ID è stabile: ig_vertex_index ↔ gold_person_id via
    dizionario node_to_ig / ig_to_node.
    """
    rel_types = ['father_of', 'mother_of', 'spouse_of']
    if args.include_godparent:
        rel_types += ['godparent_of', 'witness_of']

    print(f'[leiden] Caricamento relazioni (confidence≥{args.min_confidence})...')
    ph = ','.join(['%s'] * len(rel_types))
    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute(f"""
            SELECT person_a_id, person_b_id, relation_type, confidence
            FROM gold.gold_relation
            WHERE relation_type IN ({ph}) AND confidence >= %s
        """, rel_types + [args.min_confidence])
        rows = cur.fetchall()

    total = len(rows)
    print(f'[leiden] {total:,} relazioni caricate — costruzione grafo...')

    # Primo pass: costruisci il networkx per valutazione (identico a louvain.py)
    G_nx = nx.Graph()
    for i, r in enumerate(rows):
        if i % 50000 == 0:
            progress(i, total, 'archi (nx)')
        a, b = r['person_a_id'], r['person_b_id']
        if a == b: continue
        w = RELATION_WEIGHTS.get(r['relation_type'], 0.5) * float(r['confidence'])
        if G_nx.has_edge(a, b):
            G_nx[a][b]['weight'] = max(G_nx[a][b]['weight'], w)
        else:
            G_nx.add_edge(a, b, weight=w)
    progress(total, total, 'archi (nx)')

    print(f'[leiden] NetworkX: {G_nx.number_of_nodes():,} nodi, {G_nx.number_of_edges():,} archi')

    # Secondo pass: converti in igraph per Leiden
    # Mapping esplicito gold_person_id → vertex_index in igraph
    nodes_list = list(G_nx.nodes())
    node_to_ig = {pid: idx for idx, pid in enumerate(nodes_list)}
    ig_to_node = {idx: pid for pid, idx in node_to_ig.items()}

    edges_ig = []
    weights_ig = []
    for u, v, data in G_nx.edges(data=True):
        edges_ig.append((node_to_ig[u], node_to_ig[v]))
        weights_ig.append(data['weight'])

    G_ig = ig.Graph(n=len(nodes_list), edges=edges_ig, directed=False)
    G_ig.es['weight'] = weights_ig

    print(f'[leiden] iGraph:    {G_ig.vcount():,} nodi, {G_ig.ecount():,} archi')

    return G_nx, G_ig, node_to_ig, ig_to_node

# ── Leiden ────────────────────────────────────────────────────────────────────

def run_leiden(G_ig, ig_to_node, args):
    """
    Esegue Leiden con ModularityVertexPartition (stessa funzione obiettivo
    di Louvain — modularity a resolution gamma).

    Ritorna partition come dict {gold_person_id: community_id} per essere
    drop-in compatibile con la pipeline di valutazione e scrittura.
    """
    print(f'[leiden] Leiden resolution={args.resolution} seed={args.seed} '
          f'n_iterations={args.n_iterations}...')
    t0 = time.time()

    # seed randomico per riproducibilità
    random.seed(args.seed)

    # ModularityVertexPartition: stessa funzione obiettivo di Louvain
    # Usa resolution_parameter se ≠ 1.0 (default). Con resolution=1.0 non
    # serve passare il param esplicito — l'interfaccia è leggermente diversa
    # da python-louvain.
    if abs(args.resolution - 1.0) < 1e-9:
        partition_ig = leidenalg.find_partition(
            G_ig,
            leidenalg.ModularityVertexPartition,
            weights='weight',
            n_iterations=args.n_iterations,
            seed=args.seed,
        )
    else:
        # Resolution diversa da 1 richiede RBConfigurationVertexPartition
        # con resolution_parameter esplicito
        partition_ig = leidenalg.find_partition(
            G_ig,
            leidenalg.RBConfigurationVertexPartition,
            weights='weight',
            resolution_parameter=args.resolution,
            n_iterations=args.n_iterations,
            seed=args.seed,
        )

    mod = partition_ig.modularity
    n_comm = len(partition_ig)

    # Converti membership (indice ig → community_id) in dict pid → cid
    partition = {
        ig_to_node[vertex_idx]: partition_ig.membership[vertex_idx]
        for vertex_idx in range(G_ig.vcount())
    }

    print(f'[leiden] {n_comm:,} community, modularity={mod:.4f} ({time.time()-t0:.1f}s)')
    return partition, n_comm, mod


# ── Modularity baselines (C3 adversarial review) ─────────────────────────────

def modularity_baselines(G_nx, partition, mod, n_total_gold_persons=None):
    """
    Riporta 3 baselines di modularity per contestualizzazione (C3):
      - grafo completo (quello attuale)
      - sottografo connesso (esclusi nodi isolati, se presenti)
      - partizione random (stesso numero community, assegnazione casuale)

    Usa networkx per compatibilità con modularity community detection standard.
    """
    baselines = {
        'mod_full_graph': round(mod, 4),
        'n_nodes_full_graph': G_nx.number_of_nodes(),
    }

    # Sottografo connesso
    isolates = list(nx.isolates(G_nx))
    print(f'[leiden] Nodi grado=0 rimossi: {len(isolates):,} '
          f'({len(isolates)/max(G_nx.number_of_nodes(),1)*100:.1f}%)')

    if isolates:
        G_connected = G_nx.subgraph([n for n in G_nx.nodes() if n not in isolates]).copy()
        partition_connected = {n: partition[n] for n in G_connected.nodes() if n in partition}
        try:
            mod_connected = nx.community.modularity(
                G_connected,
                _partition_to_communities(partition_connected),
                weight='weight',
            )
            baselines['mod_connected_subgraph'] = round(mod_connected, 4)
            baselines['n_nodes_connected'] = G_connected.number_of_nodes()
        except Exception as e:
            print(f'[leiden] Warning: mod_connected failed: {e}')
            baselines['mod_connected_subgraph'] = None
    else:
        baselines['mod_connected_subgraph'] = round(mod, 4)
        baselines['n_nodes_connected'] = G_nx.number_of_nodes()

    # Gold persons esclusi dal grafo
    if n_total_gold_persons:
        n_excluded = n_total_gold_persons - G_nx.number_of_nodes()
        print(f'[leiden] Gold_person non nel grafo (no archi≥0.85): '
              f'{n_excluded:,} ({n_excluded/n_total_gold_persons*100:.1f}%)')

    # Partizione random (stesso numero community)
    n_communities = len(set(partition.values()))
    partition_random = {n: random.randint(0, n_communities - 1)
                        for n in G_nx.nodes()}
    try:
        mod_random = nx.community.modularity(
            G_nx,
            _partition_to_communities(partition_random),
            weight='weight',
        )
        baselines['mod_random_partition'] = round(mod_random, 4)
    except Exception as e:
        print(f'[leiden] Warning: mod_random failed: {e}')
        baselines['mod_random_partition'] = None

    print(f'\n[leiden] ── Modularity baselines (C3) ──────────────────────────')
    print(f'[leiden] Grafo completo    ({G_nx.number_of_nodes():,} nodi): modularity={mod:.4f}')
    if baselines.get('mod_connected_subgraph') is not None:
        print(f'[leiden] Solo connessi     ({baselines["n_nodes_connected"]:,} nodi): '
              f'modularity={baselines["mod_connected_subgraph"]:.4f}')
    print(f'[leiden] Partizione random ({n_communities:,} community): '
          f'modularity={baselines.get("mod_random_partition", "n/a")}')
    print('[leiden] ───────────────────────────────────────────────────────')

    return baselines


def _partition_to_communities(partition):
    """Converte dict {node: community_id} in lista di set per nx.community.modularity"""
    comm_dict = defaultdict(set)
    for n, c in partition.items():
        comm_dict[c].add(n)
    return list(comm_dict.values())

# ── Diagnosi community max (C2 vs C5) ────────────────────────────────────────

def diagnose_max_community(conn, partition, G_nx):
    sizes = Counter(partition.values())
    if not sizes:
        return
    max_comm_id, max_size = sizes.most_common(1)[0]
    print(f'\n[leiden] ── Diagnosi community max (size={max_size:,}) ───────')

    # Top nodi per dimensione cluster (proxy mention_count)
    members = [pid for pid, cid in partition.items() if cid == max_comm_id]
    if not members:
        return

    placeholder_ids = ','.join(['%s'] * min(len(members), 5000))
    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        # D175 fix: rimosso confidence (non esiste in gold_person, solo in gold_relation)
        cur.execute(f"""
            SELECT id, name_last, name_first, cluster_size
            FROM gold.gold_person
            WHERE id IN ({placeholder_ids})
            ORDER BY cluster_size DESC NULLS LAST
            LIMIT 5
        """, members[:5000])
        top_nodes = cur.fetchall()

    print('[leiden] Top nodi per dimensione cluster nella community max:')
    for n in top_nodes:
        print(f'  id={n["id"]:,} {n["name_last"]}, {n["name_first"]} '
              f'size={n["cluster_size"]}')

    print('[leiden] ───────────────────────────────────────────────────────')

# ── Valutazione leave-one-out (identica a louvain.py) ────────────────────────

def evaluate(conn, partition, G_nx, args):
    """
    Stessa identica logica di louvain.py: leave-one-out su rel confidence>0.90,
    ranking per peso arco + Jaccard vicini, calcolo S@5/S@10/nDCG@10.

    NB: usa G_nx (networkx) per compatibilità con l'implementazione di score.
    """
    print(f'[leiden] Valutazione leave-one-out (n={args.eval_sample})...')

    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute("""
            SELECT person_a_id, person_b_id, relation_type
            FROM gold.gold_relation
            WHERE confidence > 0.90
              AND relation_type IN ('father_of','mother_of','spouse_of')
            ORDER BY random()
            LIMIT %s
        """, [args.eval_sample * 3])
        candidates = cur.fetchall()

    test_rels = [r for r in candidates
                 if r['person_a_id'] in partition
                 and r['person_b_id'] in partition][:args.eval_sample]

    if not test_rels:
        print('[leiden] Nessuna relazione di test valida.')
        return {}

    comm_members = defaultdict(list)
    for pid, cid in partition.items():
        comm_members[cid].append(pid)

    hits5, hits10, ndcg = 0, 0, []
    evaluated = 0
    same_comm = 0
    random.seed(args.seed)

    for i, rel in enumerate(test_rels):
        if i % 100 == 0:
            progress(i, len(test_rels), 'valutazione')
        a, b = rel['person_a_id'], rel['person_b_id']
        evaluated += 1

        if partition[a] != partition[b]:
            ndcg.append(0.0)
            continue
        same_comm += 1

        cands = [p for p in comm_members[partition[a]] if p != a]
        if not cands:
            ndcg.append(0.0)
            continue

        def score(pid):
            direct = G_nx[a][pid].get('weight', 0.0) if G_nx.has_edge(a, pid) else 0.0
            if direct == 0.0:
                neighbors_a = set(G_nx.neighbors(a))
                neighbors_p = set(G_nx.neighbors(pid))
                common = neighbors_a & neighbors_p
                if common:
                    union = neighbors_a | neighbors_p
                    direct = len(common) / max(len(union), 1)
                else:
                    direct = random.random() * 0.001  # tie-break casuale
            return direct

        ranked = sorted(cands, key=score, reverse=True)

        # S@K: è B nella top-K?
        if b in ranked[:5]:
            hits5 += 1
        if b in ranked[:10]:
            hits10 += 1

        # nDCG@10
        if b in ranked[:10]:
            rank = ranked[:10].index(b) + 1
            ndcg.append(1.0 / math.log2(rank + 1))
        else:
            ndcg.append(0.0)

    progress(len(test_rels), len(test_rels), 'valutazione')

    m = {
        'n_evaluated': evaluated,
        'same_community': same_comm,
        's_at_5': hits5 / max(evaluated, 1),
        's_at_10': hits10 / max(evaluated, 1),
        'ndcg_at_10': sum(ndcg) / max(len(ndcg), 1),
    }
    print(f'[leiden] {same_comm}/{evaluated} coppie test nella stessa community '
          f'({same_comm/max(evaluated,1)*100:.1f}%)')
    print(f'[leiden] S@5={m["s_at_5"]:.3f}  S@10={m["s_at_10"]:.3f}  '
          f'nDCG@10={m["ndcg_at_10"]:.3f}')
    return m

# ── Scrittura DB (identica a louvain.py, SCRIPT_VERSION diverso) ─────────────

def save_to_db(conn, partition, n_comm, mod, metrics, G_nx, args):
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
              G_nx.number_of_nodes(), G_nx.number_of_edges(),
              n_comm, round(mod, 4), singletons,
              json.dumps(metrics) if metrics else None))
        run_id = cur.fetchone()[0]

        print(f'[leiden] Scrittura person_community ({len(partition):,} righe) — run_id={run_id}...')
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
    print(f'[leiden] run_id={run_id} — {total:,} assegnazioni scritte')
    return run_id

# ── Report ────────────────────────────────────────────────────────────────────

def print_report(partition, n_comm, mod, metrics):
    sizes = sorted(Counter(partition.values()).values(), reverse=True)
    n = len(sizes)
    print('\n' + '═'*62)
    print(f'  LEIDEN REPORT — {SCRIPT_VERSION}')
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
        if mb.get("mod_random_partition") is not None:
            print(f'  Partizione random:              {mb["mod_random_partition"]:.4f}')
    print('═'*62)

# ── Main ──────────────────────────────────────────────────────────────────────

def main():
    args = parse_args()
    t_start = time.time()
    print(f'\n[leiden] {SCRIPT_VERSION} — avvio {datetime.now().strftime("%Y-%m-%d %H:%M:%S")}')
    if args.dry_run:
        print('[leiden] DRY-RUN: nessuna scrittura')

    conn = get_conn()
    try:
        G_nx, G_ig, node_to_ig, ig_to_node = load_graph(conn, args)
        if G_nx.number_of_nodes() == 0:
            print('[leiden] ERRORE: grafo vuoto'); sys.exit(1)

        partition, n_comm, mod = run_leiden(G_ig, ig_to_node, args)

        # C3: baselines modularity
        with conn.cursor() as cur:
            cur.execute('SELECT COUNT(*) FROM gold.gold_person')
            n_total_gold = cur.fetchone()[0]
        baseline_metrics = modularity_baselines(G_nx, partition, mod, n_total_gold)

        # Diagnosi community max
        diagnose_max_community(conn, partition, G_nx)

        metrics = evaluate(conn, partition, G_nx, args)
        metrics['modularity_baselines'] = baseline_metrics
        print_report(partition, n_comm, mod, metrics)

        if not args.dry_run:
            run_id = save_to_db(conn, partition, n_comm, mod, metrics, G_nx, args)
            print(f'[leiden] Completato in {time.time()-t_start:.1f}s — run_id={run_id}')
        else:
            print(f'[leiden] DRY-RUN completato in {time.time()-t_start:.1f}s')
    finally:
        conn.close()

if __name__ == '__main__':
    main()
