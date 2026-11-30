"""
src/rs/graph_loader.py — Modulo condiviso per il caricamento del grafo (D184)

Centralizza la query a gold.gold_relation usata da:
- recommender.py (algoritmi Random/MostConnected/SameNameDecade/Neighborhood/Louvain)
- node2vec_baseline.py (A1, Fase 6)
- link_prediction_baselines.py (A2, Fase 6)

Garantisce parità di confronto tra tutti gli algoritmi: stessa lista di archi,
stesso filtro confidence, stessi tipi di relazione inclusi.

D184 scoperta 1+6: il grafo CANONICO per la valutazione RS usa min_confidence=0.70
e include godparent_of (allineato al comportamento di recommender.py:load_graph_edges).
louvain.py community detection può usare un grafo diverso (min_confidence=0.85,
no godparent_of) — ma per la VALUTAZIONE tutti gli algoritmi vedono lo stesso grafo.

Decisioni: D87, D91, D184
"""

import os
from collections import defaultdict, Counter
import psycopg2

# ── Defaults canonici per la valutazione RS (D184) ─────────────────────────
DEFAULT_MIN_CONFIDENCE = 0.70
DEFAULT_RELATION_TYPES = ('father_of', 'mother_of', 'spouse_of', 'godparent_of')


def get_conn():
    """Connessione al DB. Riusa DATABASE_URL se settato, altrimenti default Docker."""
    url = os.environ.get(
        'DATABASE_URL',
        'postgresql://genealogia_user:genealogia_pass@localhost:5433/genealogia'
    )
    return psycopg2.connect(url)


def load_graph_edges(conn,
                     min_confidence=DEFAULT_MIN_CONFIDENCE,
                     relation_types=DEFAULT_RELATION_TYPES,
                     verbose=True):
    """
    Carica gli archi gold_relation come grafo non orientato pesato.

    Returns:
        graph (dict[int, dict[int, float]]): adjacency con pesi (= confidence)
        degrees (Counter[int]): grado di ogni nodo
        n_edges (int): numero archi totali (con duplicati prima del merge)

    Note:
    - Se più archi esistono tra A e B (es. father_of + spouse_of), viene tenuto
      il peso massimo (coerente con recommender.py:load_graph_edges).
    - Self-loops (a == b) sono filtrati.
    - Il grafo è simmetrico: graph[a][b] e graph[b][a] hanno lo stesso peso.

    Args:
        conn: connessione psycopg2 attiva
        min_confidence: soglia minima confidence per includere un arco (D92)
        relation_types: tupla di tipi di relazione da includere
        verbose: stampa progresso
    """
    if verbose:
        print(f'[graph_loader] Caricamento archi (confidence>={min_confidence}, '
              f'types={list(relation_types)})...')

    placeholders = ','.join(['%s'] * len(relation_types))
    with conn.cursor() as cur:
        cur.execute(f"""
            SELECT person_a_id, person_b_id, confidence
            FROM gold.gold_relation
            WHERE relation_type IN ({placeholders})
              AND confidence >= %s
        """, list(relation_types) + [min_confidence])
        rows = cur.fetchall()

    graph = defaultdict(dict)
    degrees = Counter()
    self_loops = 0

    for a, b, conf in rows:
        if a == b:
            self_loops += 1
            continue
        w = float(conf)
        # Mantieni il peso massimo se esiste già un arco
        if b not in graph[a] or graph[a][b] < w:
            graph[a][b] = w
            graph[b][a] = w

    # Calcolo gradi (una volta sola, dopo il merge)
    for node, neighbors in graph.items():
        degrees[node] = len(neighbors)

    if verbose:
        print(f'[graph_loader] Grafo: {len(graph):,} nodi, '
              f'{sum(len(v) for v in graph.values()) // 2:,} archi unici '
              f'({len(rows):,} archi grezzi, {self_loops} self-loops scartati)')

    return graph, degrees, len(rows)


def load_test_relations(conn, sample_size=2000, seed=42, min_confidence=0.85,
                        relation_types=('father_of', 'mother_of', 'spouse_of'),
                        stratified=True, verbose=True):
    """
    Carica un campione di relazioni per la valutazione leave-one-out.

    D186 fix: confidence >= (non > stretto) e min_confidence=0.85.
    Le confidence in gold_relation sono valori discreti fissi (D163):
    father_of=0.900, mother_of=0.900, spouse_of=0.950. Il filtro
    confidence > 0.90 escludeva PER COSTRUZIONE tutti i ~824k archi
    parental — bug latente presente da D88, mascherato dal fatto che
    il sample casuale produceva sempre ~2000 spouse_of.

    D186 enhancement: stratified=True (default) — pesca N/3 archi per
    ogni relation_type, garantendo distribuzione bilanciata per la
    stratificazione D185. Senza stratification il sample è sbilanciato
    a favore dei tipi più frequenti (mother:father:spouse ≈ 4:4:1 nel
    corpus, dopo il fix del filtro).

    Args:
        sample_size: dimensione totale del sample
        seed: random seed
        min_confidence: soglia minima inclusa (>=)
        relation_types: tipi di relazione da campionare
        stratified: se True, sample bilanciato (N/len(types) per tipo)
        verbose: log

    Returns:
        list[dict] con chiavi person_a_id, person_b_id, relation_type
    """
    import psycopg2.extras

    if verbose:
        sampling_mode = 'stratified' if stratified else 'uniform'
        print(f'[graph_loader] Caricamento test relations '
              f'(n={sample_size}, seed={seed}, '
              f'confidence>={min_confidence}, mode={sampling_mode})...')

    placeholders = ','.join(['%s'] * len(relation_types))
    rows = []

    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        # Seed Postgres per ORDER BY random() riproducibile
        cur.execute('SELECT setseed(%s)', [(seed % 1000) / 1000.0 - 0.5])

        if stratified:
            # Stratified: N/len(types) per ogni relation_type
            per_type_size = sample_size // len(relation_types)
            for rt in relation_types:
                cur.execute("""
                    SELECT person_a_id, person_b_id, relation_type
                    FROM gold.gold_relation
                    WHERE confidence >= %s
                      AND relation_type = %s
                    ORDER BY random()
                    LIMIT %s
                """, [min_confidence, rt, per_type_size])
                rows_rt = cur.fetchall()
                rows.extend(rows_rt)
                if verbose:
                    print(f'[graph_loader]   {rt}: {len(rows_rt):,} caricate')
        else:
            # Uniform: sample casuale dal totale
            cur.execute(f"""
                SELECT person_a_id, person_b_id, relation_type
                FROM gold.gold_relation
                WHERE confidence >= %s
                  AND relation_type IN ({placeholders})
                ORDER BY random()
                LIMIT %s
            """, [min_confidence] + list(relation_types) + [sample_size])
            rows = cur.fetchall()

    if verbose:
        # Distribuzione finale per relation_type
        from collections import Counter
        dist = Counter(r['relation_type'] for r in rows)
        dist_str = ', '.join(f'{k}:{v}' for k, v in sorted(dist.items()))
        print(f'[graph_loader] {len(rows):,} relazioni candidate caricate '
              f'({dist_str})')

    return rows

    return rows


def load_community_partition(conn, run_id=None, verbose=True):
    """
    Carica la partition Louvain dal DB.

    Se run_id=None, prende l'ultimo run di Louvain/Leiden (NON i run del recommender).

    Returns:
        partition (dict[int, int]): person_id -> community_id
        comm_members (dict[int, list[int]]): community_id -> [person_ids]
        run_id (int): l'id effettivamente caricato
    """
    if verbose:
        print('[graph_loader] Caricamento community partition...')

    with conn.cursor() as cur:
        if run_id is None:
            cur.execute("""
                SELECT MAX(id) FROM rs.run_log
                WHERE script_version NOT LIKE 'recommender%'
                  AND script_version NOT LIKE 'node2vec%'
                  AND script_version NOT LIKE 'baselines%'
            """)
            run_id = cur.fetchone()[0]
            if run_id is None:
                raise RuntimeError('Nessun run Louvain/Leiden trovato in rs.run_log')

        cur.execute("""
            SELECT person_id, community_id
            FROM rs.person_community
            WHERE run_id = %s
        """, [run_id])
        rows = cur.fetchall()

    partition = {pid: cid for pid, cid in rows}
    comm_members = defaultdict(list)
    for pid, cid in partition.items():
        comm_members[cid].append(pid)

    if verbose:
        print(f'[graph_loader] Partition run_id={run_id}: {len(partition):,} nodi, '
              f'{len(comm_members):,} community')

    return partition, comm_members, run_id


def collect_reproducibility_metadata(seed=None):
    """
    Raccoglie metadata di riproducibilità per salvataggio in rs.run_log.notes (F2).

    Returns:
        dict con seed, hostname, git_commit, pip_freeze, cpu_info
    """
    import socket
    import platform
    import subprocess

    metadata = {
        'seed': seed,
        'hostname': socket.gethostname(),
        'platform': platform.platform(),
        'python_version': platform.python_version(),
    }

    # git commit (best effort)
    try:
        commit = subprocess.check_output(
            ['git', 'rev-parse', 'HEAD'],
            stderr=subprocess.DEVNULL,
            timeout=5
        ).decode().strip()
        metadata['git_commit'] = commit
    except (subprocess.SubprocessError, FileNotFoundError):
        metadata['git_commit'] = None

    # pip freeze (best effort) — solo nomi+versioni delle librerie chiave
    try:
        freeze = subprocess.check_output(
            ['pip', 'freeze'],
            stderr=subprocess.DEVNULL,
            timeout=10
        ).decode()
        # Filtra solo le librerie rilevanti per il progetto
        relevant = ['numpy', 'scipy', 'networkx', 'python-louvain', 'igraph',
                    'leidenalg', 'gensim', 'scikit-learn', 'scikit-posthocs',
                    'pandas', 'psycopg2-binary']
        lines = [line for line in freeze.split('\n')
                 if any(line.lower().startswith(r.lower()) for r in relevant)]
        metadata['pip_freeze'] = lines
    except (subprocess.SubprocessError, FileNotFoundError):
        metadata['pip_freeze'] = None

    return metadata


def set_global_seed(seed=42):
    """
    Imposta tutti i seed di interesse per riproducibilità (F2).

    Da chiamare all'inizio di ogni script Python della Fase 6.
    """
    import random
    import numpy as np
    random.seed(seed)
    np.random.seed(seed)
    # torch, tf opzionali — non sono dipendenze attuali ma li gestiamo per il futuro
    try:
        import torch
        torch.manual_seed(seed)
    except ImportError:
        pass
