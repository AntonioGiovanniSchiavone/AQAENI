#!/usr/bin/env python3
"""
render_community_graph.py - Fix P8 (contro-relato AQA∈NI)
Renderizza un NUCLEO FAMILIARE (ego-network) orientato, con controllo
cronologico delle relazioni genitore-figlio, come figura per il par. 5.8.

Modalita':
  default  : seed = persona col cognome dato e grado piu' alto (4-14)
  --clean  : sceglie un seed il cui nucleo (1-hop) e' cronologicamente
             coerente -> "vetrina" di una famiglia risolta correttamente
  (senza --clean le incoerenze parent/figlio vengono evidenziate in nero
   tratteggiato -> utile per illustrare un over-merge, par. 3.5)

Uso (container python-rs, ha gia' DATABASE_URL):
  docker compose --profile rs run --rm python-rs \
    python src/rs/render_community_graph.py --surname Schiavone --clean \
    --out reports/figura_nucleo_schiavone.png
  # seed esplicito:
  ... --seed-id 12345 --depth 2 --max-nodes 35 --out reports/fig.png
"""
import argparse, os, sys
import psycopg2
import networkx as nx
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.lines import Line2D

REL = ("father_of", "mother_of", "spouse_of")
EDGE_STYLE = {
    "father_of": ("#1f6f9e", "father_of"),
    "mother_of": ("#c0392b", "mother_of"),
    "spouse_of": ("#27ae60", "spouse_of"),
}
CONF_MIN = 0.85
MIN_PARENT_AGE = 12   # eta' minima plausibile del genitore alla nascita del figlio

def candidates(cur, surname, lo=4, hi=14, limit=30):
    cur.execute("""
        SELECT p.id, count(*) AS deg
        FROM gold.gold_person p
        JOIN gold.gold_relation r ON (r.person_a_id=p.id OR r.person_b_id=p.id)
        WHERE p.name_last ILIKE %s AND r.confidence >= %s
          AND r.relation_type IN ('father_of','mother_of','spouse_of')
        GROUP BY p.id HAVING count(*) BETWEEN %s AND %s
        ORDER BY deg DESC LIMIT %s;
    """, (surname, CONF_MIN, lo, hi, limit))
    return [r[0] for r in cur.fetchall()]

def edges_touching(cur, ids):
    cur.execute("""
        SELECT person_a_id, person_b_id, relation_type
        FROM gold.gold_relation
        WHERE relation_type IN ('father_of','mother_of','spouse_of')
          AND confidence >= %s
          AND (person_a_id = ANY(%s) OR person_b_id = ANY(%s));
    """, (CONF_MIN, ids, ids))
    return cur.fetchall()

def bfs_ego(cur, seed, depth, max_nodes):
    visited = {seed}; frontier = {seed}
    for _ in range(depth):
        if not frontier or len(visited) >= max_nodes:
            break
        new = set()
        for a, b, rt in edges_touching(cur, list(frontier)):
            for x in (a, b):
                if x not in visited and len(visited) + len(new) < max_nodes:
                    new.add(x)
        visited |= new; frontier = new
    sub = {(a, b, rt) for a, b, rt in edges_touching(cur, list(visited))
           if a in visited and b in visited and a != b}
    return visited, sub

def node_attrs(cur, ids):
    cur.execute("""
        SELECT id, name_first, name_last, birth_year
        FROM gold.gold_person WHERE id = ANY(%s);
    """, (list(ids),))
    labels, years = {}, {}
    for i, fn, ln, yr in cur.fetchall():
        first = (fn or "").split()[0] if fn else ""   # solo il primo nome di battesimo
        name = f"{first} {ln or ''}".strip() or str(i)
        labels[i] = name + (f"\n({yr})" if yr else "")
        years[i] = yr
    return labels, years

def violations(edges, years):
    """Archi parent->figlio impossibili: genitore nato dopo (figlio - 12)."""
    bad = set()
    for a, b, rt in edges:                       # a = genitore, b = figlio
        if rt in ("father_of", "mother_of"):
            ya, yb = years.get(a), years.get(b)
            if ya and yb and ya > yb - MIN_PARENT_AGE:
                bad.add((a, b, rt))
    return bad

def cardinality_violations(edges):
    """Archi incoerenti: un figlio con >1 padre distinto o >1 madre distinta."""
    parents = {}                                 # (figlio, tipo) -> set(genitori)
    for a, b, rt in edges:
        if rt in ("father_of", "mother_of"):
            parents.setdefault((b, rt), set()).add(a)
    bad = set()
    for (b, rt), ps in parents.items():
        if len(ps) > 1:                          # piu' di un genitore dello stesso tipo
            for a in ps:
                bad.add((a, b, rt))
    return bad

def render(seed, nodes, edges, labels, bad, card, out):
    G = nx.DiGraph()
    for n in nodes:
        G.add_node(n, label=labels.get(n, str(n)))
    for a, b, rt in edges:
        G.add_edge(a, b, rt=rt, bad=((a, b, rt) in bad), card=((a, b, rt) in card))
    try:
        pos = nx.kamada_kawai_layout(G)          # spaziatura migliore per nuclei piccoli
    except Exception:
        pos = nx.spring_layout(G, seed=42, k=2.0, iterations=300)
    plt.figure(figsize=(15, 10))
    colors = ["#f4d35e" if n == seed else "#d5e8f4" for n in G.nodes()]
    nx.draw_networkx_nodes(G, pos, node_color=colors, edgecolors="#1f6f9e",
                           node_size=1300, linewidths=1.5)
    for rt, (col, _) in EDGE_STYLE.items():
        ek = [(u, v) for u, v, d in G.edges(data=True)
              if d["rt"] == rt and not d["bad"] and not d["card"]]
        nx.draw_networkx_edges(G, pos, edgelist=ek, edge_color=col, width=2.0,
                               alpha=0.85, arrows=True, arrowsize=14,
                               connectionstyle="arc3,rad=0.06")
    bad_e = [(u, v) for u, v, d in G.edges(data=True) if d["bad"]]
    card_e = [(u, v) for u, v, d in G.edges(data=True) if d["card"] and not d["bad"]]
    if bad_e:
        nx.draw_networkx_edges(G, pos, edgelist=bad_e, edge_color="black", width=2.0,
                               style="dashed", arrows=True, arrowsize=14,
                               connectionstyle="arc3,rad=0.06")
    if card_e:
        nx.draw_networkx_edges(G, pos, edgelist=card_e, edge_color="#e67e22", width=2.4,
                               style="dashed", arrows=True, arrowsize=14,
                               connectionstyle="arc3,rad=0.06")
    nx.draw_networkx_labels(G, pos, labels={n: d["label"] for n, d in G.nodes(data=True)},
                            font_size=8)
    leg = [Line2D([0], [0], color=c, lw=2.2, label=l) for _, (c, l) in EDGE_STYLE.items()]
    if bad_e:
        leg.append(Line2D([0], [0], color="black", lw=2.0, ls="dashed",
                          label="incoerenza cronologica"))
    if card_e:
        leg.append(Line2D([0], [0], color="#e67e22", lw=2.4, ls="dashed",
                          label=">1 genitore (cardinalita')"))
    plt.legend(handles=leg, loc="upper left", fontsize=11)
    title = (f"Nucleo familiare (seed evidenziato) - {G.number_of_nodes()} persone, "
             f"{G.number_of_edges()} relazioni")
    flags = []
    if bad_e:  flags.append(f"{len(bad_e)} cronolog.")
    if card_e: flags.append(f"{len(card_e)} cardinalita'")
    if flags:
        title += "  [!] " + " + ".join(flags)
    plt.title(title, color="#1f6f9e", fontsize=14, fontweight="bold")
    plt.axis("off"); plt.tight_layout()
    plt.savefig(out, dpi=170, bbox_inches="tight", facecolor="white")
    msg = f"Salvato: {out}  ({G.number_of_nodes()} persone, {G.number_of_edges()} relazioni, seed={seed})"
    if bad_e or card_e:
        msg += f"  -- ATTENZIONE: {len(bad_e)} incoerenze cronologiche, {len(card_e)} di cardinalita' (over-merge?)"
    print(msg)

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--seed-id", type=int)
    ap.add_argument("--surname", type=str)
    ap.add_argument("--clean", action="store_true",
                    help="seed con nucleo 1-hop senza incoerenze cronologiche")
    ap.add_argument("--strict", action="store_true",
                    help="seed con nucleo 1-hop senza incoerenze cronologiche NE di cardinalita'")
    ap.add_argument("--prune-bad", action="store_true",
                    help="rimuove gli archi cronologicamente impossibili (per la vetrina)")
    ap.add_argument("--depth", type=int, default=2)
    ap.add_argument("--max-nodes", type=int, default=35)
    ap.add_argument("--run-id", type=int, help="ignorato (compat.)")
    ap.add_argument("--community-id", type=int, help="ignorato (compat.)")
    ap.add_argument("--out", default="figura_nucleo.png")
    args = ap.parse_args()

    dsn = os.getenv("DATABASE_URL",
                    "postgresql://genealogia_user:genealogia_pass@genealogia_postgres:5432/genealogia")
    conn = psycopg2.connect(dsn); cur = conn.cursor()

    if args.seed_id:
        seed = args.seed_id
    else:
        cands = candidates(cur, args.surname or "Schiavone")
        if not cands:
            sys.exit(f"Nessun candidato con cognome '{args.surname}'.")
        seed = cands[0]
        if args.clean or args.strict:            # primo candidato senza violazioni a 1-hop
            for s in cands:
                ns, es = bfs_ego(cur, s, 1, args.max_nodes)
                _, yy = node_attrs(cur, ns)
                ok = not violations(es, yy)
                if args.strict:
                    ok = ok and not cardinality_violations(es)
                if ok:
                    seed = s; break

    nodes, edges = bfs_ego(cur, seed, args.depth, args.max_nodes)
    labels, years = node_attrs(cur, nodes)
    bad = violations(edges, years)
    card = cardinality_violations(edges)
    if args.prune_bad:
        edges = {e for e in edges if e not in bad}
        bad = set()
        card = cardinality_violations(edges)
    render(seed, nodes, edges, labels, bad, card, args.out)
    cur.close(); conn.close()
