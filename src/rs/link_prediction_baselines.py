"""
src/rs/link_prediction_baselines.py — Fase 6, A2 (D181, D184)

Implementa due baseline classiche di link prediction:
- Common Neighbors (CN): |Γ(A) ∩ Γ(X)|
- Adamic-Adar (AA):     Σ 1/log|Γ(z)| per z ∈ Γ(A) ∩ Γ(X)

Riferimenti:
- Adamic & Adar 2003, "Friends and neighbors on the Web"
- Liben-Nowell & Kleinberg 2003, "The link-prediction problem for social networks"

Operano su 2-hop candidates: Γ(Γ(A)) \\ Γ(A) \\ {A}.
Diversamente da Neighborhood (1-hop) che dà 0.000 per task fragility, AA/CN
sfruttano vicini comuni come segnale di parentela mediata.

Le funzioni di scoring sono pensate per essere CHIAMATE da recommender.py
(non eseguite standalone). Lo script può comunque essere lanciato come
sanity-check rapido con il flag --sanity-check.

D184 scoperta 6: usa lo stesso grafo del recommender (min_confidence=0.70,
include godparent_of), via graph_loader.load_graph_edges.

Uso (sanity check standalone):
  python src/rs/link_prediction_baselines.py --sanity-check
  python src/rs/link_prediction_baselines.py --sanity-check --surname Schiavone
"""

import math
import argparse
import sys
import time
from collections import defaultdict

# Import del modulo condiviso (D184)
try:
    from graph_loader import (
        load_graph_edges, get_conn, set_global_seed,
        DEFAULT_MIN_CONFIDENCE, DEFAULT_RELATION_TYPES,
    )
except ImportError:
    # Fallback se eseguito da diversa working dir
    sys.path.insert(0, '.')
    from graph_loader import (
        load_graph_edges, get_conn, set_global_seed,
        DEFAULT_MIN_CONFIDENCE, DEFAULT_RELATION_TYPES,
    )


SCRIPT_VERSION = 'baselines-v1'

# ── Pre-computation: log-degree per Adamic-Adar ──────────────────────────────

def precompute_log_degrees(graph):
    """
    Pre-calcola 1/log(deg) per ogni nodo, usato come peso AA.

    Returns:
        dict[int, float] con id_nodo -> 1/log(deg). Per nodi con deg <= 1
        il valore è 0 (evita log(1) = 0 che divergerebbe e log(0) errore).
    """
    log_deg_inv = {}
    for node, neighbors in graph.items():
        deg = len(neighbors)
        if deg > 1:
            log_deg_inv[node] = 1.0 / math.log(deg)
        else:
            log_deg_inv[node] = 0.0
    return log_deg_inv


# ── Generazione candidati 2-hop ───────────────────────────────────────────────

def get_2hop_candidates(graph, person_a, hide_edge=None, exclude_direct=False):
    """
    Calcola i candidati 2-hop per il nodo person_a:
        Γ(Γ(A)) \\ {A}    (con exclude_direct=False, default)
        Γ(Γ(A)) \\ Γ(A) \\ {A}  (con exclude_direct=True)

    Default: exclude_direct=False per il task leave-one-out (D186).
    Il vicino target B viene nascosto da Γ(A) tramite hide_edge per la
    leakage prevention (D147), MA B deve poter essere riproposto come
    candidato 2-hop tramite altri vicini di A — è esattamente ciò che
    il task chiede di valutare.

    BUG storico fixato D186: la prima versione aveva exclude_direct=True
    di default, cosa che escludeva B dai candidati 2-hop e produceva
    S@K=0 sistematicamente in tutti gli algoritmi 2-hop (AA, CN).

    Args:
        graph: adjacency dict pesato
        person_a: nodo target
        hide_edge: tupla (A, B) — l'arco target nascosto per leave-one-out
        exclude_direct: se True, esclude i vicini diretti dai candidati
                        (utile per task di link prediction *pura* senza
                        ground-truth leave-one-out — NON è il caso qui).

    Returns:
        set[int]: candidati raggiungibili in 2 hop
    """
    if person_a not in graph:
        return set()

    # Vicini diretti di A, escluso eventualmente B per leave-one-out
    hidden_b = hide_edge[1] if hide_edge else None
    direct_neighbors = set(p for p in graph[person_a]
                           if p != hidden_b and p != person_a)

    if not direct_neighbors:
        return set()

    # 2-hop: vicini-dei-vicini. Importante: NON escludiamo hidden_b dai
    # candidati 2-hop perché il task chiede di rimettere B nei top-K via
    # struttura del grafo. Però hidden_b non è in direct_neighbors quindi
    # non gli arriviamo direttamente, solo via 2-hop tramite altri vicini.
    candidates = set()
    for neighbor in direct_neighbors:
        if neighbor in graph:
            for second_hop in graph[neighbor]:
                if second_hop != person_a:
                    candidates.add(second_hop)

    # exclude_direct=False (default): B può essere candidato se è
    # raggiungibile via 2-hop attraverso altri vicini di A.
    # exclude_direct=True: comportamento "true link prediction" (no LOO).
    if exclude_direct:
        candidates -= direct_neighbors

    return candidates


# ── Scoring functions ─────────────────────────────────────────────────────────

def score_common_neighbors(graph, person_a, candidates, hide_edge=None):
    """
    Common Neighbors score per ogni candidato.

    CN(A, X) = |Γ(A) ∩ Γ(X)|

    Returns:
        dict[int, float]: candidate_id -> score
    """
    if person_a not in graph:
        return {}

    hidden_b = hide_edge[1] if hide_edge else None
    neighbors_a = set(p for p in graph[person_a] if p != hidden_b)

    scores = {}
    for cand in candidates:
        if cand not in graph:
            scores[cand] = 0.0
            continue
        # Evita duplicati: per il candidato cand, Γ(cand) può contenere A.
        # In CN classico questo è OK; ma escludiamo per coerenza con leave-one-out.
        neighbors_c = set(p for p in graph[cand]
                          if p != person_a and p != hidden_b)
        scores[cand] = float(len(neighbors_a & neighbors_c))
    return scores


def score_adamic_adar(graph, person_a, candidates, log_deg_inv, hide_edge=None):
    """
    Adamic-Adar score per ogni candidato.

    AA(A, X) = Σ 1/log|Γ(z)| per z ∈ Γ(A) ∩ Γ(X)

    Returns:
        dict[int, float]: candidate_id -> score
    """
    if person_a not in graph:
        return {}

    hidden_b = hide_edge[1] if hide_edge else None
    neighbors_a = set(p for p in graph[person_a] if p != hidden_b)

    scores = {}
    for cand in candidates:
        if cand not in graph:
            scores[cand] = 0.0
            continue
        neighbors_c = set(p for p in graph[cand]
                          if p != person_a and p != hidden_b)
        common = neighbors_a & neighbors_c
        if not common:
            scores[cand] = 0.0
            continue
        scores[cand] = sum(log_deg_inv.get(z, 0.0) for z in common)
    return scores


# ── API per recommender.py ────────────────────────────────────────────────────

def algo_common_neighbors(person_a, person_b, graph, log_deg_inv=None,
                          hide_edge=None, top_k_limit=100):
    """
    Algoritmo Common Neighbors per l'integrazione in recommender.py.

    Stessa firma degli altri algoritmi: ritorna lista ordinata di candidati
    (decrescente per score), o None se non valutabile.

    Args:
        person_a: nodo target
        person_b: ground truth (per coerenza interfaccia, non usato direttamente
                  — il leave-one-out viene gestito tramite hide_edge)
        graph: adjacency dict da graph_loader
        log_deg_inv: ignorato (CN non lo usa, presente per uniformità API)
        hide_edge: tupla (a, b) — l'arco da nascondere per LOO (D147)
        top_k_limit: limite candidati restituiti (no-op se < 100)

    Returns:
        list[int] ordinata, oppure None se A non è nel grafo o non ha candidati.
    """
    # D186: exclude_direct=False per task leave-one-out (consente B come
    # candidato 2-hop tramite altri vicini di A).
    candidates = get_2hop_candidates(graph, person_a, hide_edge=hide_edge,
                                     exclude_direct=False)
    if not candidates:
        return None

    scores = score_common_neighbors(graph, person_a, candidates,
                                    hide_edge=hide_edge)
    if not scores:
        return None

    # Ordina decrescente; per CN gli zeri vanno scartati (no segnale)
    sorted_cands = sorted(scores.keys(),
                          key=lambda c: scores[c],
                          reverse=True)
    return sorted_cands[:top_k_limit]


def algo_adamic_adar(person_a, person_b, graph, log_deg_inv,
                     hide_edge=None, top_k_limit=100):
    """
    Algoritmo Adamic-Adar per l'integrazione in recommender.py.

    Args:
        log_deg_inv: pre-calcolato da precompute_log_degrees(graph) UNA VOLTA
                     fuori dal loop di valutazione.
    Returns:
        list[int] ordinata, oppure None.
    """
    # D186: exclude_direct=False per task leave-one-out
    candidates = get_2hop_candidates(graph, person_a, hide_edge=hide_edge,
                                     exclude_direct=False)
    if not candidates:
        return None

    scores = score_adamic_adar(graph, person_a, candidates, log_deg_inv,
                               hide_edge=hide_edge)
    if not scores:
        return None

    sorted_cands = sorted(scores.keys(),
                          key=lambda c: scores[c],
                          reverse=True)
    return sorted_cands[:top_k_limit]


# ── Sanity check standalone (D184) ───────────────────────────────────────────
# Verifica che l'algoritmo funzioni meccanicamente prima di integrarlo
# nel framework di valutazione completo.

def sanity_check(surname='Schiavone', n_persons=5, top_k=10):
    """
    Per N persone con un cognome dato, calcola i top-K candidati AA e CN
    e stampa il risultato per ispezione manuale.

    Outcome atteso:
    - Le persone con AA score > 0 hanno almeno un vicino comune con il candidato
    - Per famiglie ben documentate (Schiavone D91), tra i top-10 dovrebbero
      apparire fratelli/cugini noti
    """
    print(f'\n[sanity-check] Cognome: {surname}')
    print(f'[sanity-check] Persone da analizzare: {n_persons}, top-K: {top_k}\n')

    set_global_seed(42)
    conn = get_conn()
    try:
        # Carica grafo canonico
        graph, degrees, _ = load_graph_edges(conn, verbose=True)
        log_deg_inv = precompute_log_degrees(graph)

        # Trova N persone con il cognome
        with conn.cursor() as cur:
            cur.execute("""
                SELECT id, name_first, name_last
                FROM gold.gold_person
                WHERE name_last ILIKE %s
                  AND id IN (SELECT person_a_id FROM gold.gold_relation)
                LIMIT %s
            """, [f'{surname}%', n_persons])
            target_persons = cur.fetchall()

        if not target_persons:
            print(f'[sanity-check] Nessuna persona trovata con cognome {surname}')
            return

        # Per ogni persona, mostra top-K AA e CN
        for pid, first, last in target_persons:
            print(f'\n── Persona ID={pid}: {first} {last} ──')
            if pid not in graph:
                print(f'   (non nel grafo, deg=0)')
                continue
            print(f'   Vicini diretti: {len(graph[pid])} '
                  f'(top-3 per peso: '
                  f'{sorted(graph[pid].items(), key=lambda x: -x[1])[:3]})')

            # AA top-K
            cands_aa = algo_adamic_adar(pid, None, graph, log_deg_inv,
                                        top_k_limit=top_k)
            if cands_aa:
                with conn.cursor() as cur:
                    cur.execute("""
                        SELECT id, name_first, name_last
                        FROM gold.gold_person
                        WHERE id = ANY(%s)
                    """, [cands_aa])
                    name_lookup = {r[0]: (r[1], r[2]) for r in cur.fetchall()}
                print(f'   Top-{top_k} Adamic-Adar:')
                for i, c in enumerate(cands_aa, 1):
                    nf, nl = name_lookup.get(c, ('?', '?'))
                    score = sum(log_deg_inv.get(z, 0)
                                for z in (set(graph[pid]) & set(graph.get(c, {}))))
                    print(f'     {i:2d}. ID={c:>7d}  {nf} {nl}  (AA={score:.3f})')
            else:
                print(f'   AA: nessun candidato 2-hop')

    finally:
        conn.close()


# ── Main ──────────────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--sanity-check', action='store_true',
                        help='Esegui sanity check su un cognome')
    parser.add_argument('--surname', type=str, default='Schiavone',
                        help='Cognome per sanity check (default: Schiavone)')
    parser.add_argument('--n-persons', type=int, default=5,
                        help='Numero persone da analizzare')
    parser.add_argument('--top-k', type=int, default=10,
                        help='Top-K candidati da mostrare')
    args = parser.parse_args()

    if args.sanity_check:
        sanity_check(surname=args.surname,
                     n_persons=args.n_persons,
                     top_k=args.top_k)
    else:
        print('Questo modulo è una libreria — usa --sanity-check per testarlo,')
        print('oppure importalo da recommender.py per la valutazione completa.')


if __name__ == '__main__':
    main()


# ═══════════════════════════════════════════════════════════════════════════
# D208 — Resource Allocation (Zhou, Lü & Zhang 2009; survey Lü-Zhou 2011)
# Identico ad Adamic-Adar salvo il peso: 1/deg(z) invece di 1/log(deg(z)).
# ═══════════════════════════════════════════════════════════════════════════

def precompute_inv_degrees(graph):
    """
    Pre-calcola 1/deg per ogni nodo, usato come peso RA.
    Per nodi con deg == 0 il valore è 0.
    """
    inv_deg = {}
    for node, neighbors in graph.items():
        deg = len(neighbors)
        inv_deg[node] = 1.0 / deg if deg > 0 else 0.0
    return inv_deg


def score_resource_allocation(graph, person_a, candidates, inv_deg, hide_edge=None):
    """
    RA(A, X) = somma di 1/|Γ(z)| per z in Γ(A) ∩ Γ(X).
    Stessa struttura di score_adamic_adar (stessa gestione hide_edge).
    """
    if person_a not in graph:
        return {}

    hidden_b = hide_edge[1] if hide_edge else None
    neighbors_a = set(p for p in graph[person_a] if p != hidden_b)

    scores = {}
    for cand in candidates:
        if cand not in graph:
            scores[cand] = 0.0
            continue
        neighbors_c = set(p for p in graph[cand]
                          if p != person_a and p != hidden_b)
        common = neighbors_a & neighbors_c
        scores[cand] = sum(inv_deg.get(z, 0.0) for z in common) if common else 0.0
    return scores


def algo_resource_allocation(person_a, person_b, graph, inv_deg,
                             hide_edge=None, top_k_limit=100):
    """
    Resource Allocation per l'integrazione in recommender.py.
    Stessa interfaccia di algo_adamic_adar; candidati 2-hop identici
    (exclude_direct=False per il task leave-one-out, cfr. D186).
    """
    candidates = get_2hop_candidates(graph, person_a, hide_edge=hide_edge,
                                     exclude_direct=False)
    if not candidates:
        return None
    scores = score_resource_allocation(graph, person_a, candidates, inv_deg,
                                       hide_edge=hide_edge)
    ranked = sorted(scores, key=lambda c: scores[c], reverse=True)
    return ranked[:top_k_limit] if ranked else None


# ═══════════════════════════════════════════════════════════════════════════
# D208 — Personalized PageRank via forward push locale
# (Andersen, Chung & Lang, FOCS 2006). Nessun training: propagazione locale
# di massa dal seed sul grafo pesato. alpha=0.15 (damping 0.85 standard),
# eps=1e-5. Iperparametri di default NON ottimizzati (dichiarato in §5.3).
# L'arco target (A,B) è mascherato in ENTRAMBE le direzioni durante la
# propagazione: B è raggiungibile solo per vie indirette (LOO onesto).
# ═══════════════════════════════════════════════════════════════════════════

from collections import deque as _deque


def algo_ppr(person_a, person_b, graph, hide_edge=None,
             alpha=0.15, eps=1e-5, max_pushes=200000, top_k_limit=100):
    """
    Personalized PageRank locale dal seed person_a.

    Args:
        alpha: probabilità di teletrasporto (damping 1-alpha = 0.85)
        eps:   soglia residuo/peso_uscente per il push (approssimazione ACL)
        max_pushes: tetto di sicurezza sul numero di push
    Returns:
        list[int] candidati ordinati per massa PPR (escluso person_a),
        oppure None se il seed non è nel grafo o nessun nodo riceve massa.
    """
    if person_a not in graph:
        return None
    hidden_b = hide_edge[1] if hide_edge else None

    def out_edges(u):
        for v, w in graph.get(u, {}).items():
            if (u == person_a and v == hidden_b) or \
               (u == hidden_b and v == person_a):
                continue  # maschera l'arco target nei due sensi
            yield v, w

    wsum_cache = {}

    def wsum(u):
        s = wsum_cache.get(u)
        if s is None:
            s = sum(w for _, w in out_edges(u))
            wsum_cache[u] = s
        return s

    p = {}
    r = {person_a: 1.0}
    queue = _deque([person_a])
    in_queue = {person_a}
    pushes = 0

    while queue and pushes < max_pushes:
        u = queue.popleft()
        in_queue.discard(u)
        ru = r.get(u, 0.0)
        du = wsum(u)
        if du <= 0.0:                      # nodo pendente: massa assorbita
            p[u] = p.get(u, 0.0) + ru
            r[u] = 0.0
            continue
        if ru < eps * du:                  # residuo sotto soglia: skip
            continue
        pushes += 1
        p[u] = p.get(u, 0.0) + alpha * ru
        r[u] = 0.0
        share = (1.0 - alpha) * ru
        for v, w in out_edges(u):
            rv = r.get(v, 0.0) + share * (w / du)
            r[v] = rv
            if v not in in_queue and rv >= eps * max(wsum(v), 1e-12):
                queue.append(v)
                in_queue.add(v)

    if not p:
        return None
    ranked = sorted((c for c in p if c != person_a),
                    key=lambda c: p[c], reverse=True)
    return ranked[:top_k_limit] if ranked else None
