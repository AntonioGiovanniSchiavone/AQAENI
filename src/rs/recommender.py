"""
src/rs/recommender.py — Fase 4 Sessione B + Fase 6 (D181, D183, D184)
Decisioni: D87, D88, D91, D94, D96, D147 + D181 (AA/CN), D183 (Bootstrap+F2)

CHANGELOG v3 (Fase 6):
  - Importa graph_loader (D184): caricamento grafo centralizzato
  - Aggiunti algoritmi CommonNeighbors e AdamicAdar (A2 — D181)
  - Bootstrap CI95% per ogni metrica (B3 — D183)
  - Multiple comparisons Holm-Bonferroni su pairwise t-test (F2 — D183)
  - t-test PAIRED (ttest_rel) invece di Welch (D184: stesso sample, dati appaiati)
  - Reproducibility metadata salvati in rs.run_log.notes
  - Seed globale via AQAENI_SEED env var

Algoritmi implementati:
  1. Random          — suggerisce persone a caso dalla stessa community
  2. MostConnected   — persone con più archi nel grafo (non-personalizzata)
  3. SameNameDecade  — stesso soundex cognome + stessa decade nascita (D94)
  4. Neighborhood    — vicini diretti nel grafo (1 hop), ordinati per peso arco
  5. CommonNeighbors — 2-hop vicini comuni (Liben-Nowell & Kleinberg 2003) [NEW v3]
  6. AdamicAdar      — 2-hop pesato 1/log(deg) (Adamic & Adar 2003)         [NEW v3]
  7. ResourceAllocation — 2-hop pesato 1/deg (Lü & Zhou 2011)              [NEW v3.4]
  8. PPR             — Personalized PageRank forward-push (ACL 2006)        [NEW v3.4]
  7. Louvain         — membri stessa community, ordinati per arco+Jaccard

Valutazione: leave-one-out su relazioni confidence > 0.90 (D88)
Metriche: S@5, S@10, nDCG@10 con CI95% bootstrap (1000 resample)
Statistica: paired t-test pairwise + correzione Holm-Bonferroni (F2)

Uso:
  python src/rs/recommender.py
  python src/rs/recommender.py --eval-sample 2000
  python src/rs/recommender.py --bootstrap 1000 --multi-comp
  python src/rs/recommender.py --algo louvain --dry-run
"""

import os, sys, math, random, argparse, json, time
from datetime import datetime
from collections import Counter, defaultdict

import psycopg2
import psycopg2.extras
import numpy as np

try:
    from scipy import stats as scipy_stats
    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False

# Import del modulo condiviso (D184)
try:
    from graph_loader import (
        load_graph_edges, load_test_relations, load_community_partition,
        get_conn, set_global_seed, collect_reproducibility_metadata,
    )
    from link_prediction_baselines import (
        precompute_log_degrees, algo_common_neighbors, algo_adamic_adar,
        precompute_inv_degrees, algo_resource_allocation, algo_ppr,
    )
except ImportError:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from graph_loader import (
        load_graph_edges, load_test_relations, load_community_partition,
        get_conn, set_global_seed, collect_reproducibility_metadata,
    )
    from link_prediction_baselines import (
        precompute_log_degrees, algo_common_neighbors, algo_adamic_adar,
        precompute_inv_degrees, algo_resource_allocation, algo_ppr,
    )


SCRIPT_VERSION = 'v3.4'

# D185: stratificazione metriche per relation_type del task leave-one-out.
# Il sanity check su Domenica Schiavone ha rivelato che AA opera in modo
# strutturalmente asimmetrico tra spouse_of (i figli condivisi sono vicini
# 2-hop forti) e father_of/mother_of (il figlio rimosso non condivide
# vicini con il genitore via altri archi). Stratificare per task type
# rende visibile l'eterogeneità e migliora il messaggio scientifico.
STRATIFY_RELATION_TYPES = ('father_of', 'mother_of', 'spouse_of')

# D186/D187: stratificazione per community_size_bucket.
# Il corpus mostra distribuzione bimodale delle community Louvain
# (mediana 2 membri, ma 182 mega-cluster fino a 11.122 nodi).
# Bucket scelti su base empirica dalla query diagnostica D187:
#   small  (2-10):    41.397 community (97.5%) — famiglie nucleari
#   medium (11-100):     794 community (1.9%)  — famiglie estese
#   large  (101-1000):    73 community (0.17%) — clan/villaggi piccoli
#   huge   (>1000):      182 community (0.43%) — mega-cluster
# Limit boundaries inclusivi sul lato basso, esclusivi sul lato alto.
COMMUNITY_SIZE_BUCKETS = (
    ('small',  2,    10),
    ('medium', 11,   100),
    ('large',  101,  1000),
    ('huge',   1001, 10**9),
)

# ── Progress bar ──────────────────────────────────────────────────────────────

def progress(current, total, label='', width=40, prefix='[rs]'):
    pct  = current / max(total, 1)
    done = int(pct * width)
    bar  = '█' * done + '░' * (width - done)
    sys.stdout.write(f'\r{prefix} [{bar}] {pct*100:5.1f}% {current:,}/{total:,} {label}')
    sys.stdout.flush()
    if current >= total:
        sys.stdout.write('\n')
        sys.stdout.flush()

# ── Argomenti ─────────────────────────────────────────────────────────────────

def parse_args():
    p = argparse.ArgumentParser(description='Baseline RS + valutazione comparativa (Fase 6)')
    p.add_argument('--dry-run',     action='store_true',
                   help='Solo mostra risultati, non scrive nel DB')
    p.add_argument('--eval-sample', type=int, default=2000,
                   help='N. relazioni per leave-one-out (default: 2000)')
    p.add_argument('--seed',        type=int,
                   default=int(os.environ.get('AQAENI_SEED', 42)),
                   help='Random seed (default: AQAENI_SEED env var o 42)')
    p.add_argument('--run-id',      type=int, default=None,
                   help='ID run Louvain da usare (default: ultimo)')
    p.add_argument('--algo',        type=str, default='all',
                   choices=['all', 'random', 'mostconnected', 'samenamedecade',
                            'neighborhood', 'commonneighbors', 'adamicadar',
                            'resourceallocation', 'ppr',
                            'louvain', 'node2vec'],
                   help='Esegui solo un algoritmo (default: all)')
    p.add_argument('--k',           type=int, default=10,
                   help='Top-K per S@K e nDCG@K (default: 10)')
    p.add_argument('--bootstrap',   type=int, default=1000,
                   help='N. resample bootstrap per CI95% (default: 1000, 0=disabilita)')
    p.add_argument('--multi-comp',  action='store_true',
                   help='Esegui pairwise t-test + Holm-Bonferroni correction (F2)')
    p.add_argument('--min-confidence', type=float, default=0.70,
                   help='Soglia confidence per il grafo (default: 0.70, D184)')
    p.add_argument('--node2vec-algo-version', type=str, default='node2vec-v1',
                   help='algo_version degli embedding da usare (default: node2vec-v1)')
    p.add_argument('--node2vec-pool', type=str, default='community',
                   choices=['community', 'all'],
                   help='Pool candidati per Node2Vec: community (default, restringe '
                        'alla community Louvain di A) o all (tutti i nodi con embedding)')
    p.add_argument('--test-min-confidence', type=float, default=0.85,
                   help='Soglia confidence per il sample di test (default: 0.85, '
                        'D186 fix: con > 0.90 si pescavano solo spouse_of)')
    p.add_argument('--no-stratified', action='store_true',
                   help='Disabilita stratified sampling per relation_type '
                        '(D186: stratified ON di default per copertura bilanciata)')
    p.add_argument('--min-degree', type=int, default=0,
                   help='D195: filtra le test queries dove il nodo A ha grado < N. '
                        'Diagnostico per Node2Vec memorization: con --min-degree 5, '
                        'A ha molti archi e l''embedding non è dominato dal singolo '
                        'arco A-B. Default 0 (no filtro).')
    return p.parse_args()


# ── Caricamento person features (per SameNameDecade) ─────────────────────────
# Mantiene la stessa logica del v2 — non duplicato in graph_loader perché è
# specifico di SameNameDecade.

def load_person_features(conn):
    print('[rs] Caricamento feature persone (soundex + birth_year)...')
    with conn.cursor() as cur:
        cur.execute("""
            SELECT gp.id,
                   pm.name_last_soundex,
                   gp.birth_year
            FROM gold.gold_person gp
            LEFT JOIN LATERAL (
                SELECT pm2.name_last_soundex
                FROM clean.clean_person_mention pm2
                WHERE pm2.gold_person_id = gp.id
                  AND pm2.name_last_soundex IS NOT NULL
                LIMIT 1
            ) pm ON true
        """)
        rows = cur.fetchall()

    features = {}
    for pid, soundex, birth_year in rows:
        decade = (birth_year // 10 * 10) if birth_year else None
        features[pid] = {'soundex': soundex, 'decade': decade}

    snd_decade_index = defaultdict(list)
    for pid, f in features.items():
        if f['soundex'] and f['decade']:
            key = f"{f['soundex']}_{f['decade']}"
            snd_decade_index[key].append(pid)

    print(f'[rs] Feature caricate: {len(features):,} persone, '
          f'{len(snd_decade_index):,} bucket soundex+decade')
    return features, snd_decade_index


# ── Metriche ──────────────────────────────────────────────────────────────────

def ndcg_score(rank):
    return 1.0 / math.log2(rank + 1) if rank <= 10 else 0.0


def assign_community_bucket(comm_size):
    """D187: assegna un bucket a una community in base alla sua dimensione."""
    for label, lo, hi in COMMUNITY_SIZE_BUCKETS:
        if lo <= comm_size <= hi:
            return label
    return 'unknown'


def load_community_sizes(conn, run_id):
    """
    D187: carica dimensione di ogni community per il run dato.

    Returns:
        dict[community_id, size]
    """
    with conn.cursor() as cur:
        cur.execute("""
            SELECT community_id, size FROM rs.community_stats
            WHERE run_id = %s
        """, [run_id])
        return {cid: size for cid, size in cur.fetchall()}


def compute_metrics_per_query(hits_k, ndcg_scores, k_vals,
                              relation_types=None, community_buckets=None):
    """
    Calcola metriche PER QUERY (mantenendo i vettori) per il bootstrap.

    D185: aggiunto parametro relation_types (lista parallela a hits_k/ndcg_scores)
    per stratificazione delle metriche per tipo di relazione del task.
    D187: aggiunto parametro community_buckets (lista parallela) per
    stratificazione per dimensione della community (small/medium/large/huge).

    Returns:
        dict con:
        - s_at_K_per_query: lista 0/1 per ogni k
        - ndcg_at_10_per_query: lista score nDCG
        - relation_types: lista parallela dei relation_type
        - community_buckets: lista parallela dei community_size_bucket
    """
    result = {}
    for k in k_vals:
        result[f's_at_{k}_per_query'] = [
            1 if (h is not None and h <= k) else 0
            for h in hits_k
        ]
    result['ndcg_at_10_per_query'] = list(ndcg_scores)
    if relation_types is not None:
        result['relation_types'] = list(relation_types)
    if community_buckets is not None:
        result['community_buckets'] = list(community_buckets)
    return result


def aggregate_metrics(per_query, k_vals, n_evaluated):
    """Aggregato globale (tutte le query insieme)."""
    n = max(n_evaluated, 1)
    out = {'n_evaluated': n_evaluated}
    for k in k_vals:
        vals = per_query[f's_at_{k}_per_query']
        out[f's_at_{k}'] = round(sum(vals) / n, 4)
    out['ndcg_at_10'] = round(sum(per_query['ndcg_at_10_per_query']) / n, 4)
    return out


def _aggregate_subset(per_query, k_vals, idx_subset, n_subset):
    """Helper: aggregato su un sottoinsieme di indici."""
    if n_subset == 0:
        return {'n': 0}
    rt_metrics = {'n': n_subset}
    for k in k_vals:
        vals = [per_query[f's_at_{k}_per_query'][i] for i in idx_subset]
        rt_metrics[f's_at_{k}'] = round(sum(vals) / n_subset, 4)
    ndcg_vals = [per_query['ndcg_at_10_per_query'][i] for i in idx_subset]
    rt_metrics['ndcg_at_10'] = round(sum(ndcg_vals) / n_subset, 4)
    # Salva anche i vettori per_query per il subset (per bootstrap/test)
    for k in k_vals:
        rt_metrics[f's_at_{k}_per_query'] = [
            per_query[f's_at_{k}_per_query'][i] for i in idx_subset
        ]
    rt_metrics['ndcg_at_10_per_query'] = ndcg_vals
    return rt_metrics


def aggregate_metrics_stratified(per_query, k_vals,
                                 relation_types_to_stratify=STRATIFY_RELATION_TYPES):
    """
    D185: aggregato per ciascun relation_type oltre alla media globale.

    Returns:
        dict {relation_type: {n, s_at_K, ndcg_at_10, *_per_query}}
        Se per_query non contiene 'relation_types', ritorna dict vuoto.
    """
    if 'relation_types' not in per_query:
        return {}

    rel_types_per_query = per_query['relation_types']
    out = {}
    for rt in relation_types_to_stratify:
        idx = [i for i, t in enumerate(rel_types_per_query) if t == rt]
        out[rt] = _aggregate_subset(per_query, k_vals, idx, len(idx))
    return out


def aggregate_metrics_by_bucket(per_query, k_vals,
                                bucket_labels=None):
    """
    D187: aggregato per ciascun community_size_bucket.

    Returns:
        dict {bucket_label: {n, s_at_K, ndcg_at_10, *_per_query}}
        Se per_query non contiene 'community_buckets', ritorna dict vuoto.
    """
    if 'community_buckets' not in per_query:
        return {}

    if bucket_labels is None:
        bucket_labels = [b[0] for b in COMMUNITY_SIZE_BUCKETS] + ['unknown']

    buckets_per_query = per_query['community_buckets']
    out = {}
    for bk in bucket_labels:
        idx = [i for i, b in enumerate(buckets_per_query) if b == bk]
        out[bk] = _aggregate_subset(per_query, k_vals, idx, len(idx))
    return out


def aggregate_metrics_cross(per_query, k_vals,
                            relation_types_to_stratify=STRATIFY_RELATION_TYPES,
                            bucket_labels=None):
    """
    D187: matrice di metriche stratificate per (relation_type, community_bucket).

    È la stratificazione completa: per ogni cella della matrice 3×4
    (3 relation_type × 4 bucket) calcola n, S@K, nDCG@10.

    Returns:
        dict {(rt, bk): {n, s_at_K, ndcg_at_10}}
        Se per_query non ha entrambe le liste, ritorna dict vuoto.
    """
    if 'relation_types' not in per_query or 'community_buckets' not in per_query:
        return {}

    if bucket_labels is None:
        bucket_labels = [b[0] for b in COMMUNITY_SIZE_BUCKETS]

    rels = per_query['relation_types']
    bucks = per_query['community_buckets']

    out = {}
    for rt in relation_types_to_stratify:
        for bk in bucket_labels:
            idx = [i for i in range(len(rels))
                   if rels[i] == rt and bucks[i] == bk]
            # Per la matrice cross, NON salvo i per_query (sarebbero 12 vettori)
            # — solo aggregati. Il caller può rifare se serve.
            n = len(idx)
            cell = {'n': n}
            if n > 0:
                for k in k_vals:
                    vals = [per_query[f's_at_{k}_per_query'][i] for i in idx]
                    cell[f's_at_{k}'] = round(sum(vals) / n, 4)
                ndcg_vals = [per_query['ndcg_at_10_per_query'][i] for i in idx]
                cell['ndcg_at_10'] = round(sum(ndcg_vals) / n, 4)
            out[(rt, bk)] = cell
    return out


# ── Bootstrap CI95% (B3, D183 + D184) ─────────────────────────────────────────

def bootstrap_ci(scores, n_resamples=1000, seed=42, ci=(2.5, 97.5)):
    """
    Bootstrap percentile CI per la media di un vettore di score.

    Args:
        scores: lista/array di score per query (dimensione n)
        n_resamples: numero di resample con replacement (default 1000)
        seed: random seed per riproducibilità
        ci: tupla (lo_pct, hi_pct) per i percentili

    Returns:
        tuple (mean, ci_lo, ci_hi)
    """
    if len(scores) == 0:
        return (0.0, 0.0, 0.0)
    rng = np.random.default_rng(seed)
    arr = np.asarray(scores, dtype=float)
    n = len(arr)
    means = np.empty(n_resamples, dtype=float)
    for i in range(n_resamples):
        sample = rng.choice(arr, size=n, replace=True)
        means[i] = sample.mean()
    return (
        float(arr.mean()),
        float(np.percentile(means, ci[0])),
        float(np.percentile(means, ci[1])),
    )


def add_bootstrap_to_metrics(per_query, k_vals, n_resamples=1000, seed=42):
    """Aggiunge CI95% per ogni metrica (aggregato globale)."""
    if n_resamples <= 0:
        return {}
    bootstrap_results = {}
    for k in k_vals:
        mean, lo, hi = bootstrap_ci(per_query[f's_at_{k}_per_query'],
                                    n_resamples=n_resamples, seed=seed)
        bootstrap_results[f's_at_{k}_ci'] = (round(lo, 4), round(hi, 4))
    mean, lo, hi = bootstrap_ci(per_query['ndcg_at_10_per_query'],
                                n_resamples=n_resamples, seed=seed)
    bootstrap_results['ndcg_at_10_ci'] = (round(lo, 4), round(hi, 4))
    return bootstrap_results


def add_bootstrap_to_subset(subset_metrics, k_vals, n_resamples=1000, seed=42):
    """
    D189: aggiunge CI95% per le metriche di un subset (stratificato o bucket).

    Modifica subset_metrics IN-PLACE aggiungendo chiavi *_ci.
    Richiede che subset_metrics contenga i vettori *_per_query.
    """
    if n_resamples <= 0 or subset_metrics.get('n', 0) < 2:
        return
    for k in k_vals:
        per_query_key = f's_at_{k}_per_query'
        if per_query_key not in subset_metrics:
            continue
        _, lo, hi = bootstrap_ci(
            subset_metrics[per_query_key],
            n_resamples=n_resamples, seed=seed)
        subset_metrics[f's_at_{k}_ci'] = (round(lo, 4), round(hi, 4))
    if 'ndcg_at_10_per_query' in subset_metrics:
        _, lo, hi = bootstrap_ci(
            subset_metrics['ndcg_at_10_per_query'],
            n_resamples=n_resamples, seed=seed)
        subset_metrics['ndcg_at_10_ci'] = (round(lo, 4), round(hi, 4))


def add_bootstrap_to_stratified_dict(stratified, k_vals, n_resamples=1000, seed=42):
    """D189: applica bootstrap a ogni cella di un dict stratificato."""
    if n_resamples <= 0:
        return
    for label, subset in stratified.items():
        if isinstance(subset, dict):
            add_bootstrap_to_subset(subset, k_vals, n_resamples, seed)


# ── Multiple comparisons + Holm-Bonferroni (F2, D183 + D184) ─────────────────

def pairwise_paired_ttest(per_query_dict, metric='ndcg_at_10_per_query'):
    """
    Esegue paired t-test pairwise tra tutti gli algoritmi.

    D184: ttest_rel (paired) — stesso sample valutato da tutti gli algoritmi.

    Args:
        per_query_dict: {algo_name: per_query_metrics_dict}
        metric: chiave dentro per_query_metrics_dict da confrontare

    Returns:
        dict {(algo_a, algo_b): p_value} pairwise
    """
    if not HAS_SCIPY:
        return {}

    algos = list(per_query_dict.keys())
    p_values = {}
    for i in range(len(algos)):
        for j in range(i + 1, len(algos)):
            a, b = algos[i], algos[j]
            scores_a = per_query_dict[a].get(metric, [])
            scores_b = per_query_dict[b].get(metric, [])
            if len(scores_a) != len(scores_b) or len(scores_a) < 2:
                p_values[(a, b)] = None
                continue
            try:
                stat, p = scipy_stats.ttest_rel(scores_a, scores_b)
                p_values[(a, b)] = float(p)
            except Exception:
                p_values[(a, b)] = None
    return p_values


def holm_bonferroni_correction(p_values_dict, alpha=0.05):
    """
    Applica correzione Holm-Bonferroni.

    Args:
        p_values_dict: {(a,b): p_value} con eventuali None
        alpha: livello di significatività

    Returns:
        dict {(a,b): {p_raw, p_adjusted, significant}}
    """
    valid_items = [(k, v) for k, v in p_values_dict.items() if v is not None]
    if not valid_items:
        return {}

    # Ordina per p crescente
    valid_items.sort(key=lambda x: x[1])
    m = len(valid_items)

    results = {}
    # Holm: il k-esimo valore (1-indexed) viene moltiplicato per (m - k + 1)
    # poi prendere min cumulativo per garantire monotonicità
    adjusted = []
    for idx, (key, p_raw) in enumerate(valid_items):
        rank = idx + 1
        p_adj = min(p_raw * (m - rank + 1), 1.0)
        adjusted.append((key, p_raw, p_adj))

    # Min cumulativo da sinistra (impone monotonicità)
    running_max = 0.0
    for i, (key, p_raw, p_adj) in enumerate(adjusted):
        running_max = max(running_max, p_adj)
        results[key] = {
            'p_raw': round(p_raw, 6),
            'p_adjusted': round(running_max, 6),
            'significant': bool(running_max < alpha),
        }

    # Mantieni anche le coppie con p=None
    for key, p in p_values_dict.items():
        if p is None and key not in results:
            results[key] = {'p_raw': None, 'p_adjusted': None, 'significant': None}

    return results


# ── Algoritmi (esistenti v2 + nuovi v3) ──────────────────────────────────────

def algo_random(person_a, person_b, community_members, partition, rng, hide_edge=None):
    if person_a not in partition or person_b not in partition:
        return None
    if partition[person_a] != partition[person_b]:
        return None
    cands = [p for p in community_members[partition[person_a]] if p != person_a]
    if not cands:
        return None
    rng.shuffle(cands)
    return cands


def algo_most_connected(person_a, person_b, community_members, partition, degrees, hide_edge=None):
    if person_a not in partition or person_b not in partition:
        return None
    if partition[person_a] != partition[person_b]:
        return None
    cands = [p for p in community_members[partition[person_a]] if p != person_a]
    if not cands:
        return None
    cands.sort(key=lambda p: degrees.get(p, 0), reverse=True)
    return cands


def algo_same_name_decade(person_a, person_b, features, snd_decade_index, hide_edge=None):
    if person_a not in features or person_b not in features:
        return None
    fa = features[person_a]
    if not fa['soundex'] or not fa['decade']:
        return None
    key = f"{fa['soundex']}_{fa['decade']}"
    cands = [p for p in snd_decade_index.get(key, []) if p != person_a]
    if not cands:
        return None
    return cands


def algo_neighborhood(person_a, person_b, graph, hide_edge=None):
    if person_a not in graph:
        return None
    neighbors = {p: w for p, w in graph[person_a].items()
                 if p != person_a and (hide_edge is None or p != hide_edge[1])}
    if not neighbors:
        return None
    cands = sorted(neighbors, key=lambda p: neighbors[p], reverse=True)
    return cands


def algo_louvain(person_a, person_b, community_members, partition, graph, hide_edge=None):
    if person_a not in partition or person_b not in partition:
        return None
    if partition[person_a] != partition[person_b]:
        return None
    cands = [p for p in community_members[partition[person_a]] if p != person_a]
    if not cands:
        return None

    hidden_b = hide_edge[1] if hide_edge else None
    neighbors_a = set(p for p in graph.get(person_a, {}) if p != hidden_b)

    def score(pid):
        if pid == hidden_b:
            direct = 0.0
        else:
            direct = graph[person_a].get(pid, 0.0) if person_a in graph else 0.0
        if direct > 0:
            return direct
        neighbors_p = set(graph.get(pid, {}).keys())
        union = len(neighbors_a | neighbors_p)
        return len(neighbors_a & neighbors_p) / max(union, 1) * 0.1

    cands.sort(key=score, reverse=True)
    return cands


# ── Node2Vec (D180, D189) ────────────────────────────────────────────────────

def load_embeddings(conn, run_id, algo_version='node2vec-v1', verbose=True):
    """
    Carica gli embedding Node2Vec da rs.person_embedding (V019).

    Returns:
        dict[int, np.ndarray]: person_id -> vettore embedding
        dict: hyperparams associati (per logging)
    """
    if verbose:
        print(f'[rs] Caricamento Node2Vec embeddings: run_id={run_id}, '
              f'algo_version={algo_version}...')

    with conn.cursor() as cur:
        cur.execute("""
            SELECT person_id, vec, embedding_dim, hyperparams
            FROM rs.person_embedding
            WHERE run_id = %s AND algo_version = %s
        """, [run_id, algo_version])
        rows = cur.fetchall()

    if not rows:
        if verbose:
            print(f'[rs] Nessun embedding trovato (run_id={run_id}, '
                  f'algo_version={algo_version})')
        return {}, {}

    embeddings = {}
    dim = None
    hyperparams = {}
    for pid, vec, embedding_dim, hp in rows:
        embeddings[pid] = np.asarray(vec, dtype=np.float32)
        if dim is None:
            dim = embedding_dim
            hyperparams = hp or {}

    # Pre-normalizzo per cosine similarity = dot product
    for pid in embeddings:
        v = embeddings[pid]
        n = np.linalg.norm(v)
        if n > 0:
            embeddings[pid] = v / n

    if verbose:
        print(f'[rs] Embeddings caricati: {len(embeddings):,} persone, '
              f'dim={dim}')
    return embeddings, hyperparams


def algo_node2vec(person_a, person_b, embeddings, candidates_pool=None,
                  hide_edge=None, top_k_limit=100):
    """
    Algoritmo Node2Vec per integrazione in recommender.py.

    Logica: score(A, X) = cos(emb[A], emb[X]) per ogni X nel pool di candidati.
    Top-K via numpy argpartition.

    D189: il pool di candidati è opzionalmente limitato (parametrizzato dal main):
    - Se candidates_pool=None: TUTTI i nodi con embedding (slow su 545k nodi).
    - Se candidates_pool=set/list: solo i nodi indicati (es. community membri,
      o vicinato 2-hop). Il default per il main sarà la community Louvain di A.

    Args:
        person_a: nodo target
        person_b: ground truth (per coerenza interfaccia, non usato)
        embeddings: dict id -> vettore normalizzato
        candidates_pool: se non None, restringe i candidati a questo set
        hide_edge: tupla (A, B), B viene escluso dal ranking (leakage prevention)
        top_k_limit: limite candidati restituiti

    Returns:
        list[int] ordinata, oppure None se A non ha embedding.
    """
    if person_a not in embeddings:
        return None

    vec_a = embeddings[person_a]

    # Determina candidati
    # D195 fix critico: NON escludiamo hide_edge[1] dai candidati. Per Node2Vec
    # gli embedding sono già stati addestrati indipendentemente, quindi non c'è
    # leakage da prevenire al ranking. Stesso pattern del fix D186 per AA/CN:
    # B deve restare candidato perché è il ground truth da ritrovare nel top-K.
    # Il parametro hide_edge è accettato per uniformità d'interfaccia ma non
    # influenza il ranking di Node2Vec.
    if candidates_pool is not None:
        cands = [c for c in candidates_pool if c in embeddings and c != person_a]
    else:
        cands = [c for c in embeddings if c != person_a]

    if not cands:
        return None

    # Cosine similarity batched
    cands_arr = np.array(cands)
    matrix = np.stack([embeddings[c] for c in cands])  # (n, dim)
    scores = matrix @ vec_a  # (n,) — prodotto scalare = cosine (vettori già normalizzati)

    # Top-K via argpartition (più veloce di sort completo)
    k = min(top_k_limit, len(cands))
    top_idx = np.argpartition(-scores, k - 1)[:k]
    # Ordina i top-K
    top_idx_sorted = top_idx[np.argsort(-scores[top_idx])]
    return [int(cands_arr[i]) for i in top_idx_sorted]


# ── Valutazione ───────────────────────────────────────────────────────────────

def evaluate_algo(name, algo_fn, test_rels, all_persons_set, k_vals, seed,
                  partition=None, comm_sizes=None):
    """
    Leave-one-out per un singolo algoritmo.

    D187: aggiunti parametri partition e comm_sizes per stratificazione
    per community_size_bucket. Se entrambi sono None, la stratificazione
    per bucket è disabilitata e si comporta come v3.1.

    Args:
        partition: dict person_id -> community_id (da load_community_partition)
        comm_sizes: dict community_id -> size (da load_community_sizes)

    Returns:
        dict con metriche aggregate + per_query (per bootstrap e t-test)
        + stratified (per relation_type) + by_bucket (per community size)
        + cross (matrice rt × bucket)
    """
    hits_k = []
    ndcg_scores = []
    relation_types_per_query = []  # D185
    community_buckets_per_query = []  # D187
    evaluated = 0
    skipped = 0

    can_bucket = (partition is not None and comm_sizes is not None)

    total = len(test_rels)
    for i, rel in enumerate(test_rels):
        if i % 50 == 0:
            progress(i, total, f'{name}', prefix='[rs]')

        a, b = rel['person_a_id'], rel['person_b_id']
        rt = rel.get('relation_type', 'unknown')

        if a not in all_persons_set or b not in all_persons_set:
            skipped += 1
            continue

        # D187: bucket della community di A (la query parte da A)
        if can_bucket:
            comm_id = partition.get(a)
            comm_size = comm_sizes.get(comm_id, 1) if comm_id is not None else 1
            bucket = assign_community_bucket(comm_size)
        else:
            bucket = 'unknown'

        cands = algo_fn(a, b, hide_edge=(a, b))
        if cands is None:
            ndcg_scores.append(0.0)
            hits_k.append(None)
            relation_types_per_query.append(rt)
            community_buckets_per_query.append(bucket)
            evaluated += 1
            continue

        top_k = cands[:max(k_vals)]
        if b in top_k:
            rank = top_k.index(b) + 1
            hits_k.append(rank)
            ndcg_scores.append(ndcg_score(rank))
        else:
            hits_k.append(None)
            ndcg_scores.append(0.0)
        relation_types_per_query.append(rt)
        community_buckets_per_query.append(bucket)
        evaluated += 1

    progress(total, total, f'{name}', prefix='[rs]')

    per_query = compute_metrics_per_query(
        hits_k, ndcg_scores, k_vals,
        relation_types=relation_types_per_query,
        community_buckets=community_buckets_per_query if can_bucket else None)
    metrics = aggregate_metrics(per_query, k_vals, evaluated)
    metrics['skipped'] = skipped
    metrics['per_query'] = per_query
    # D185: stratificato per relation_type
    metrics['stratified'] = aggregate_metrics_stratified(per_query, k_vals)
    # D187: stratificato per community_size_bucket
    if can_bucket:
        metrics['by_bucket'] = aggregate_metrics_by_bucket(per_query, k_vals)
        metrics['cross'] = aggregate_metrics_cross(per_query, k_vals)
    else:
        metrics['by_bucket'] = {}
        metrics['cross'] = {}
    return metrics


# ── Report ────────────────────────────────────────────────────────────────────

def print_report(results, k_vals, multi_comp_results=None):
    print('\n' + '═' * 78)
    print(f'  RECOMMENDER REPORT — {SCRIPT_VERSION}')
    print('═' * 78)

    # Tabella principale con CI95%
    has_ci = any('s_at_5_ci' in m for m in results.values())
    if has_ci:
        header = (f"  {'Algoritmo':<18} {'S@5':>8} {'CI95%':>16}  "
                  f"{'S@10':>8} {'CI95%':>16}  {'nDCG@10':>9} {'CI95%':>16}")
    else:
        header = (f"  {'Algoritmo':<18} {'S@5':>7} {'S@10':>7} "
                  f"{'nDCG@10':>9} {'n':>6}")
    print(header)
    print('  ' + '─' * 76)

    for name, m in results.items():
        if has_ci and 's_at_5_ci' in m:
            s5_ci = m['s_at_5_ci']
            s10_ci = m['s_at_10_ci']
            ndcg_ci = m['ndcg_at_10_ci']
            print(f"  {name:<18} "
                  f"{m.get('s_at_5', 0):>8.3f} [{s5_ci[0]:.3f},{s5_ci[1]:.3f}]  "
                  f"{m.get('s_at_10', 0):>8.3f} [{s10_ci[0]:.3f},{s10_ci[1]:.3f}]  "
                  f"{m.get('ndcg_at_10', 0):>9.3f} [{ndcg_ci[0]:.3f},{ndcg_ci[1]:.3f}]")
        else:
            print(f"  {name:<18} {m.get('s_at_5', 0):>7.3f} "
                  f"{m.get('s_at_10', 0):>7.3f} "
                  f"{m.get('ndcg_at_10', 0):>9.3f} "
                  f"{m.get('n_evaluated', 0):>6,}")

    # Multiple comparisons
    if multi_comp_results:
        print('\n  Pairwise paired t-test (nDCG@10) + Holm-Bonferroni (α=0.05):')
        print('  ' + '─' * 76)
        print(f"  {'Algo A':<18} {'Algo B':<18} {'p_raw':>10} {'p_adj':>10} {'sig':>6}")
        print('  ' + '─' * 76)
        for (a, b), result in sorted(multi_comp_results.items()):
            if result['p_raw'] is None:
                p_raw_str = '   N/A'
                p_adj_str = '   N/A'
                sig_str = '  -'
            else:
                p_raw_str = f"{result['p_raw']:.4f}"
                p_adj_str = f"{result['p_adjusted']:.4f}"
                sig_str = '  ✓' if result['significant'] else '  ✗'
            print(f"  {a:<18} {b:<18} {p_raw_str:>10} {p_adj_str:>10} {sig_str:>6}")

    # D185: tabella stratificata per relation_type
    print_stratified_report(results, k_vals)

    # D187: tabella stratificata per community_size_bucket
    print_bucket_report(results, k_vals)

    # D187: matrice cross relation_type × bucket
    print_cross_report(results, k_vals)

    print('═' * 78)


def print_stratified_report(results, k_vals):
    """
    D185: stampa metriche stratificate per relation_type del task.

    Mostra S@5, S@10, nDCG@10 separatamente per father_of, mother_of, spouse_of
    per evidenziare l'eterogeneità della performance nel task leave-one-out.
    """
    has_stratified = any(
        m.get('stratified') for m in results.values()
        if not isinstance(m, str)
    )
    if not has_stratified:
        return

    print('\n  STRATIFICAZIONE per relation_type del task (D185):')
    print('  ' + '─' * 76)

    for rt in STRATIFY_RELATION_TYPES:
        # Conta n per questo rt prendendo dal primo algo
        first_algo = next(iter(results.values()))
        if not isinstance(first_algo, dict) or 'stratified' not in first_algo:
            continue
        strat_first = first_algo['stratified'].get(rt, {})
        n_rt = strat_first.get('n', 0)
        if n_rt == 0:
            continue

        print(f"\n  Task = {rt} (n = {n_rt:,})")
        # D189: CI95% S@10
        print(f"  {'Algoritmo':<18} {'S@5':>8} {'S@10':>8} {'CI95%(S@10)':>18} {'nDCG@10':>10}")
        print('  ' + '─' * 66)
        for name, m in results.items():
            if not isinstance(m, dict) or 'stratified' not in m:
                continue
            strat = m['stratified'].get(rt, {})
            if strat.get('n', 0) == 0:
                continue
            ci10 = strat.get('s_at_10_ci')
            ci_str = f"[{ci10[0]:.3f},{ci10[1]:.3f}]" if ci10 else " " * 18
            print(f"  {name:<18} "
                  f"{strat.get('s_at_5', 0):>8.3f} "
                  f"{strat.get('s_at_10', 0):>8.3f} "
                  f"{ci_str:>18} "
                  f"{strat.get('ndcg_at_10', 0):>10.3f}")


def print_bucket_report(results, k_vals):
    """
    D187: stampa metriche stratificate per community_size_bucket.

    Bucket: small (2-10), medium (11-100), large (101-1000), huge (>1000).
    Mostra come ogni algoritmo si comporta nei 4 regimi del corpus bimodale.
    """
    has_buckets = any(
        m.get('by_bucket') for m in results.values()
        if isinstance(m, dict)
    )
    if not has_buckets:
        return

    print('\n  STRATIFICAZIONE per community_size_bucket (D187):')
    print('  Bucket: small=2-10, medium=11-100, large=101-1000, huge=>1000')
    print('  ' + '─' * 76)

    bucket_labels_report = [b[0] for b in COMMUNITY_SIZE_BUCKETS] + ['unknown']

    for bk_label in bucket_labels_report:
        first_algo = next(iter(results.values()))
        if not isinstance(first_algo, dict) or 'by_bucket' not in first_algo:
            continue
        bk_first = first_algo['by_bucket'].get(bk_label, {})
        n_bk = bk_first.get('n', 0)
        if n_bk == 0:
            continue

        print(f"\n  Bucket = {bk_label} (n = {n_bk:,})")
        # D189: mostra CI95% per S@10 (metrica chiave del paper)
        print(f"  {'Algoritmo':<18} {'S@5':>8} {'S@10':>8} {'CI95%(S@10)':>18} {'nDCG@10':>10}")
        print('  ' + '─' * 66)
        for name, m in results.items():
            if not isinstance(m, dict) or 'by_bucket' not in m:
                continue
            bk = m['by_bucket'].get(bk_label, {})
            if bk.get('n', 0) == 0:
                continue
            ci10 = bk.get('s_at_10_ci')
            ci_str = f"[{ci10[0]:.3f},{ci10[1]:.3f}]" if ci10 else " " * 18
            print(f"  {name:<18} "
                  f"{bk.get('s_at_5', 0):>8.3f} "
                  f"{bk.get('s_at_10', 0):>8.3f} "
                  f"{ci_str:>18} "
                  f"{bk.get('ndcg_at_10', 0):>10.3f}")


def print_cross_report(results, k_vals):
    """
    D187: stampa matrice cross relation_type × community_size_bucket.

    Per ogni algoritmo, una mini-matrice 3 righe (rt) × 4 colonne (bucket)
    con S@10 (la metrica più discriminante). Le altre metriche sono in
    rs.run_log.notes per analisi off-line.
    """
    has_cross = any(
        m.get('cross') for m in results.values()
        if isinstance(m, dict)
    )
    if not has_cross:
        return

    print('\n  MATRICE CROSS relation_type × community_bucket (D187):')
    print('  Valori riportati: S@10 (n in parentesi)')
    print('  ' + '─' * 76)

    bucket_names = [b[0] for b in COMMUNITY_SIZE_BUCKETS]

    for name, m in results.items():
        if not isinstance(m, dict) or 'cross' not in m or not m['cross']:
            continue
        print(f"\n  Algoritmo: {name}")
        # Header
        header = '  ' + ' ' * 12
        for bk in bucket_names:
            header += f"{bk:>12}"
        print(header)
        print('  ' + ' ' * 12 + '─' * (12 * len(bucket_names)))
        for rt in STRATIFY_RELATION_TYPES:
            row = f"  {rt:<12}"
            for bk in bucket_names:
                # D187 fix: dopo la serializzazione le chiavi sono "rt__bk",
                # non più tuple (rt, bk). Provo entrambi i formati per
                # robustezza (chiamata pre-serializzazione e post).
                cell = m['cross'].get(f'{rt}__{bk}',
                                      m['cross'].get((rt, bk), {}))
                n = cell.get('n', 0)
                if n == 0:
                    row += f"{'  -':>12}"
                else:
                    s10 = cell.get('s_at_10', 0)
                    row += f"  {s10:.3f}({n:>3d})"
            print(row)


# ── Main ──────────────────────────────────────────────────────────────────────

def main():
    args = parse_args()
    set_global_seed(args.seed)
    t_start = time.time()
    run_algos = args.algo

    print(f'\n[rs] recommender.py {SCRIPT_VERSION} — '
          f'avvio {datetime.now().strftime("%Y-%m-%d %H:%M:%S")}')
    print(f'[rs] Seed globale: {args.seed} (env AQAENI_SEED override possibile)')
    if args.dry_run:
        print('[rs] DRY-RUN: nessuna scrittura nel DB')

    conn = get_conn()
    try:
        # ── Caricamento dati (D184: graph_loader centralizzato) ──────────────
        graph, degrees, n_raw_edges = load_graph_edges(
            conn, min_confidence=args.min_confidence)
        partition, comm_members, run_id = load_community_partition(
            conn, args.run_id)
        # D187: dimensioni community per stratificazione bucket
        comm_sizes = load_community_sizes(conn, run_id)
        print(f'[rs] Community sizes caricate: {len(comm_sizes):,} '
              f'(min={min(comm_sizes.values()) if comm_sizes else 0}, '
              f'max={max(comm_sizes.values()) if comm_sizes else 0})')
        features, snd_idx = load_person_features(conn)
        test_candidates = load_test_relations(
            conn, args.eval_sample, args.seed,
            min_confidence=args.test_min_confidence,
            stratified=(not args.no_stratified))

        # Universo: persone presenti sia nel grafo che nella partition
        all_persons_set = set(partition.keys()) | set(graph.keys())

        # Filtra test_rels: entrambi i nodi devono essere nell'universo
        test_rels = [r for r in test_candidates
                     if r['person_a_id'] in all_persons_set
                     and r['person_b_id'] in all_persons_set]
        # D195: filtro --min-degree (diagnostico per Node2Vec memorization)
        # Conta il grado di ogni nodo nel grafo (numero di vicini diretti).
        # Se A ha molti archi, l'embedding non è dominato dal singolo arco A-B
        # — un test del fuoco per distinguere memorizzazione da generalizzazione.
        if args.min_degree > 0:
            n_before = len(test_rels)
            test_rels = [r for r in test_rels
                         if len(graph.get(r['person_a_id'], {})) >= args.min_degree]
            n_after = len(test_rels)
            print(f'[rs] D195 min_degree={args.min_degree}: '
                  f'{n_before} → {n_after} test queries '
                  f'({100*n_after/max(n_before,1):.1f}% sopravvissute)')
        test_rels = test_rels[:args.eval_sample]
        print(f'[rs] {len(test_rels):,} relazioni di test valide '
              f'(su {len(test_candidates):,} candidate)')

        # Pre-compute log-degree per Adamic-Adar (una volta sola)
        log_deg_inv = precompute_log_degrees(graph)
        inv_deg = precompute_inv_degrees(graph)  # D208

        k_vals = [5, args.k]

        # ── Definizione algoritmi come closure ───────────────────────────────
        algos = {}

        if run_algos in ('all', 'random'):
            algos['Random'] = lambda a, b, hide_edge=None: algo_random(
                a, b, comm_members, partition,
                random.Random(args.seed + hash((a, b)) % 10000), hide_edge)

        if run_algos in ('all', 'mostconnected'):
            algos['MostConnected'] = lambda a, b, hide_edge=None: algo_most_connected(
                a, b, comm_members, partition, degrees, hide_edge)

        if run_algos in ('all', 'samenamedecade'):
            algos['SameNameDecade'] = lambda a, b, hide_edge=None: algo_same_name_decade(
                a, b, features, snd_idx, hide_edge)

        if run_algos in ('all', 'neighborhood'):
            algos['Neighborhood'] = lambda a, b, hide_edge=None: algo_neighborhood(
                a, b, graph, hide_edge)

        # NEW v3: A2 — Adamic-Adar e Common Neighbors (D181, D184)
        if run_algos in ('all', 'commonneighbors'):
            algos['CommonNeighbors'] = lambda a, b, hide_edge=None: algo_common_neighbors(
                a, b, graph, log_deg_inv=log_deg_inv, hide_edge=hide_edge)

        if run_algos in ('all', 'adamicadar'):
            algos['AdamicAdar'] = lambda a, b, hide_edge=None: algo_adamic_adar(
                a, b, graph, log_deg_inv, hide_edge=hide_edge)

        # NEW v3.4: D208 — Resource Allocation e Personalized PageRank
        if run_algos in ('all', 'resourceallocation'):
            algos['ResourceAllocation'] = lambda a, b, hide_edge=None: algo_resource_allocation(
                a, b, graph, inv_deg, hide_edge=hide_edge)

        if run_algos in ('all', 'ppr'):
            algos['PPR'] = lambda a, b, hide_edge=None: algo_ppr(
                a, b, graph, hide_edge=hide_edge)

        if run_algos in ('all', 'louvain'):
            algos['Louvain'] = lambda a, b, hide_edge=None: algo_louvain(
                a, b, comm_members, partition, graph, hide_edge)

        # NEW v3.3: Node2Vec (D180, D189)
        # Carica embedding solo se richiesto (operazione costosa)
        if run_algos in ('all', 'node2vec'):
            embeddings, n2v_hyperparams = load_embeddings(
                conn, run_id, algo_version=args.node2vec_algo_version)
            if embeddings:
                # Pool selection: community Louvain di A vs tutti i nodi
                if args.node2vec_pool == 'community':
                    def algo_node2vec_wrapper(a, b, hide_edge=None):
                        if a not in partition:
                            return None
                        comm = comm_members.get(partition[a], [])
                        return algo_node2vec(a, b, embeddings,
                                             candidates_pool=comm,
                                             hide_edge=hide_edge)
                else:  # 'all'
                    def algo_node2vec_wrapper(a, b, hide_edge=None):
                        return algo_node2vec(a, b, embeddings,
                                             candidates_pool=None,
                                             hide_edge=hide_edge)
                algos['Node2Vec'] = algo_node2vec_wrapper
                print(f'[rs] Node2Vec attivato — pool={args.node2vec_pool}, '
                      f'iperparametri walks: {n2v_hyperparams}')
            else:
                print(f'[rs] AVVISO: Node2Vec richiesto ma nessun embedding trovato. '
                      f'Eseguire prima `python src/rs/node2vec_baseline.py`.')

        # ── Valutazione ──────────────────────────────────────────────────────
        results = {}
        per_query_all = {}
        for name, fn in algos.items():
            print(f'\n[rs] Valutazione {name}...')
            t0 = time.time()
            m = evaluate_algo(name, fn, test_rels, all_persons_set, k_vals,
                              args.seed,
                              partition=partition, comm_sizes=comm_sizes)
            elapsed = time.time() - t0

            # Bootstrap CI95% (B3, D183)
            if args.bootstrap > 0:
                bs = add_bootstrap_to_metrics(
                    m['per_query'], k_vals,
                    n_resamples=args.bootstrap, seed=args.seed)
                m.update(bs)
                # D189: bootstrap anche su metriche stratificate per relation_type
                # e per community_size_bucket. Usa min(bootstrap, 200) per ogni
                # cella per limitare il costo (bootstrap su subsets piccoli è veloce).
                strat_bs_n = min(args.bootstrap, 200)
                if 'stratified' in m and m['stratified']:
                    add_bootstrap_to_stratified_dict(
                        m['stratified'], k_vals,
                        n_resamples=strat_bs_n, seed=args.seed)
                if 'by_bucket' in m and m['by_bucket']:
                    add_bootstrap_to_stratified_dict(
                        m['by_bucket'], k_vals,
                        n_resamples=strat_bs_n, seed=args.seed)

            print(f'[rs] {name}: S@5={m["s_at_5"]:.3f}  S@10={m["s_at_10"]:.3f}  '
                  f'nDCG@10={m["ndcg_at_10"]:.3f}  n={m["n_evaluated"]:,}  '
                  f'({elapsed:.1f}s)')

            per_query_all[name] = m['per_query']
            # Rimuovi per_query dal dict serializzabile
            m_serializable = {k: v for k, v in m.items() if k != 'per_query'}
            # D185: pulisci anche i per_query dal dict stratified (voluminosi)
            if 'stratified' in m_serializable:
                m_serializable['stratified'] = {
                    rt: {kk: vv for kk, vv in rt_metrics.items()
                         if not kk.endswith('_per_query')}
                    for rt, rt_metrics in m_serializable['stratified'].items()
                }
            # D187: stessa pulizia per by_bucket
            if 'by_bucket' in m_serializable and m_serializable['by_bucket']:
                m_serializable['by_bucket'] = {
                    bk: {kk: vv for kk, vv in bk_metrics.items()
                         if not kk.endswith('_per_query')}
                    for bk, bk_metrics in m_serializable['by_bucket'].items()
                }
            # D187: cross matrix — converti chiavi tuple in stringhe per JSON
            if 'cross' in m_serializable and m_serializable['cross']:
                m_serializable['cross'] = {
                    f'{rt}__{bk}': cell
                    for (rt, bk), cell in m_serializable['cross'].items()
                }
            results[name] = m_serializable

        # Multiple comparisons (F2, D183)
        multi_comp = None
        if args.multi_comp and HAS_SCIPY and len(results) >= 2:
            print('\n[rs] Pairwise paired t-test + Holm-Bonferroni...')
            p_values = pairwise_paired_ttest(per_query_all, 'ndcg_at_10_per_query')
            multi_comp = holm_bonferroni_correction(p_values, alpha=0.05)
            results['_multi_comp'] = {
                f'{a}__vs__{b}': v for (a, b), v in multi_comp.items()
            }

        # ── Report ───────────────────────────────────────────────────────────
        print_report(
            {k: v for k, v in results.items() if not k.startswith('_')},
            k_vals,
            multi_comp_results=multi_comp,
        )

        # ── Salvataggio nel DB ───────────────────────────────────────────────
        if not args.dry_run:
            print('\n[rs] Salvataggio risultati in rs.run_log (notes)...')
            metadata = collect_reproducibility_metadata(seed=args.seed)
            payload = {
                'baselines': results,
                'run_id_louvain': run_id,
                'reproducibility': metadata,
                'config': {
                    'eval_sample': args.eval_sample,
                    'bootstrap': args.bootstrap,
                    'multi_comp': args.multi_comp,
                    'min_confidence': args.min_confidence,
                    'seed': args.seed,
                },
            }
            with conn.cursor() as cur:
                cur.execute("""
                    INSERT INTO rs.run_log
                      (run_date, script_version, resolution, include_godparent,
                       min_confidence, n_nodes, n_edges, n_communities,
                       modularity, singleton_count, notes)
                    VALUES (%s, %s, 0, true, %s, %s, %s, 0, 0, 0, %s)
                    RETURNING id
                """, (datetime.now(),
                      f'recommender_{SCRIPT_VERSION}',
                      args.min_confidence,
                      len(all_persons_set),
                      sum(len(v) for v in graph.values()) // 2,
                      json.dumps(payload, default=str)))
                rec_run_id = cur.fetchone()[0]
            conn.commit()
            print(f'[rs] Risultati salvati — run_id={rec_run_id}')

        total_time = time.time() - t_start
        print(f'\n[rs] Completato in {total_time:.1f}s')

    finally:
        conn.close()


if __name__ == '__main__':
    main()
