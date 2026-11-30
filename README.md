# AQA∈NI — *«A cu' apparteni?»*

**Ricostruzione di identità e legami familiari da registri parrocchiali calabresi (1590–1954), con community detection e recommender system people-to-people.**

Progetto per il corso di *Sistemi Intelligenti per Internet* (Prof. Giuseppe Sansonetti), Corso di Laurea Magistrale in Ingegneria Informatica, Università Roma Tre.

> Il nome è un rebus della domanda calabrese *«a cu' apparteni?»* («a chi appartieni?»), con cui nei paesi si chiedeva a qualcuno la sua famiglia: **AQA** si legge «a cu' a-», il simbolo **∈** si legge «appartiene a», **NI** chiude la parola.

---

## In breve

Il sistema parte da 608 registri parrocchiali e civili trascritti della provincia di Reggio Calabria e:

1. **ricostruisce le persone** (*entity resolution*): decide quali menzioni di un nome si riferiscono alla stessa persona, in un corpus con pochi cognomi, nomi ripetuti tra generazioni e grafie instabili;
2. **costruisce un grafo genealogico** (*knowledge graph*) con le relazioni padre–figlio, madre–figlio e coniuge;
3. **individua le comunità familiari** con Louvain (verifica con Leiden);
4. **suggerisce parenti non ancora collegati** confrontando dieci algoritmi di raccomandazione, con valutazione per sottogruppi e verifica del *leakage*.

| Grandezza | Valore (esecuzione di riferimento) |
| --- | --- |
| Registri / località / periodo | 608 file / 62 località / 1590–1954 |
| Atti / menzioni (clean layer) | 657.673 / 2.303.317 |
| Persone ricostruite (gold layer) | 730.894 |
| Relazioni genealogiche | 927.420 |
| Nodi / collegamenti del grafo | 549.786 / 763.785 |
| Comunità Louvain / modularity | 43.560 / 0,9388 |
| Node2Vec S@10: protocollo standard → k-fold con riaddestramento | 0,795 → 0,224 |

---

## Architettura

La pipeline è organizzata in tre *layer*, ciascuno in uno schema PostgreSQL separato, più uno schema per il recommender:

```
benvanrijswijk.com (608 pagine HTML)
        │  crawler / parser / ingest            (Node.js)
        ▼
  raw    righe delle tabelle, così come sono scritte
        │  cleaner                              (Node.js)
        ▼
  clean  atti e menzioni interpretate (date, nomi, ruoli, formule «fu»)
        │  populate-features → resolver ×2 → build-family-units   (Node.js)
        ▼
  gold   persone (gold_person), relazioni, family unit
        │  louvain / leiden / recommender / node2vec              (Python)
        ▼
  rs     partizioni in comunità, embedding, risultati delle valutazioni
```

**Entity resolution in sintesi**

- *Blocking* per codice Soundex del cognome (adattato all'italiano) e decennio di nascita stimato.
- Punteggio di somiglianza con pesi fissati a mano: nucleo (cognome, nome, anno di nascita, cognomi dei genitori) più cinque segnali attivabili (geografia, famiglia, fratelli, padrino, nonni).
- Fusione con Union-Find sopra la soglia 0,85 (0,92 oltre 15 menzioni) e **rollback** delle fusioni che violano vincoli biologici (battesimi multipli, atti dopo la morte, arco temporale eccessivo).
- **Due iterazioni**: la prima costruisce le *family unit*, la seconda le usa come segnale.

---

## Struttura del repository

```
.
├── src/
│   ├── crawler.js               download delle pagine HTML
│   ├── parser.js                riconoscimento delle tabelle (13 schemi di colonne)
│   ├── ingest.js                caricamento nel raw layer
│   ├── cleaner.js               raw → clean
│   ├── populate-features.js     codici fonetici e anno di nascita stimato
│   ├── resolver.js              entity resolution (clean → gold)
│   ├── build-family-units.js    family unit e controllo del genere
│   ├── validate-gold.js         controlli di coerenza sul gold layer
│   ├── blocking-experiment.js   confronto tra strategie di blocking
│   ├── ingestion-report.js      report di ingestione
│   └── rs/
│       ├── graph_loader.py              caricamento del grafo e delle prove
│       ├── louvain.py                   community detection (Louvain)
│       ├── leiden.py                    community detection (Leiden, verifica)
│       ├── recommender.py               dieci algoritmi, bootstrap, Holm-Bonferroni
│       ├── link_prediction_baselines.py Common Neighbors, Adamic–Adar, RA, PPR
│       ├── node2vec_baseline.py         Node2Vec (protocollo standard)
│       ├── node2vec_kfold.py            Node2Vec k-fold con riaddestramento
│       └── render_community_graph.py    visualizzazione delle comunità
├── migrations/                  V001–V024 + script ripetibili R__ (Flyway)
├── docker-compose.yml           PostgreSQL 16.3, Flyway, pgAdmin, ambiente Python
├── Dockerfile.rs                immagine Python per la parte di raccomandazione
├── full_pipeline_v2g.bat        pipeline completa (Windows)
└── ablation_t1.bat              ablation cumulativa dei segnali (Windows)
```

---

## Requisiti

- Docker e Docker Compose
- Node.js 22
- Python 3.11 (fornito dall'immagine `python-rs`, non serve installarlo)
- Almeno 24 GB di RAM assegnati a Docker per l'esecuzione completa: la configurazione di PostgreSQL in `docker-compose.yml` è tarata per una macchina con 32 GB

---

## Avvio rapido

### 1. Configurazione

Creare un file `.env` nella radice del progetto (non è versionato):

```env
POSTGRES_DB=genealogia
POSTGRES_USER=genealogia_user
POSTGRES_PASSWORD=<password>
POSTGRES_PORT=5432
PGADMIN_EMAIL=<email>
PGADMIN_PASSWORD=<password>
PGADMIN_PORT=5050
DATABASE_URL=postgresql://genealogia_user:<password>@localhost:5432/genealogia
```

### 2. Database e migrazioni

```bash
docker compose up -d postgres
docker compose up flyway
npm install
```

### 3. Pipeline di entity resolution

Su Windows lo script esegue tutti i passi, con controlli intermedi:

```bat
full_pipeline_v2g.bat               :: con pause di verifica
full_pipeline_v2g.bat --skip-verify :: senza pause
full_pipeline_v2g.bat --from-step 7 :: riprende dal resolver (iterazione 1)
```

I passi principali, eseguibili anche singolarmente:

```bash
node src/ingest.js                      # download + parsing (--skip-crawl se i file sono già scaricati)
node src/cleaner.js
node src/populate-features.js
node src/resolver.js --locality armo --dry-run   # prova su una sola località
node src/resolver.js                    # iterazione 1
node src/build-family-units.js
# reset del gold layer preservando le family unit, poi:
node src/resolver.js                    # iterazione 2
node src/build-family-units.js
node src/validate-gold.js
```

Il resolver accetta anche `RESOLVER_FEATURE_FLAGS` per attivare solo alcuni segnali (usato dall'ablation): ad esempio `RESOLVER_FEATURE_FLAGS=geo,family` oppure `__NONE__` per il solo nucleo.

### 4. Community detection e recommender

```bash
docker compose --profile rs run --rm python-rs python src/rs/louvain.py
docker compose --profile rs run --rm python-rs python src/rs/leiden.py
docker compose --profile rs run --rm python-rs python src/rs/node2vec_baseline.py --workers 10 --eval-sample 2000
docker compose --profile rs run --rm python-rs python src/rs/recommender.py --eval-sample 2000 --bootstrap 1000 --multi-comp --algos all
docker compose --profile rs run --rm python-rs python src/rs/node2vec_kfold.py --workers 10 --eval-sample 2000
```

La valutazione k-fold riaddestra Node2Vec cinque volte: richiede diverse ore (circa 29 ore nell'esecuzione di riferimento).

---

## Riproducibilità

- La struttura del database è interamente definita dalle migrazioni Flyway: partendo da un database vuoto si ottiene la stessa struttura su qualsiasi macchina. L'intera pipeline è stata replicata su un'installazione separata come verifica.
- Gli script Python fissano un seme casuale (default 42) e salvano parametri e metadati di ogni esecuzione in `rs.run_log`.
- Due esecuzioni del resolver con la stessa configurazione possono differire di meno dello 0,5% sul numero di persone, perché l'ordine in cui il database restituisce le menzioni non è fissato.

---

## Limiti noti

I limiti principali, misurati nel corso del progetto:

- **Fusione di fratelli.** Il punteggio non penalizza nomi di battesimo diversi: fratelli nati a breve distanza possono essere fusi in un'unica persona.
- **Genitori frammentati.** La finestra decennale del blocking separa menzioni dello stesso genitore che cadono in decenni diversi.
- **Validazione.** Il gold standard comprende 28 famiglie; le misure di precisione sono indicative.
- **Leakage residuo.** Le comunità sono calcolate sull'intero grafo, comprese le relazioni da ritrovare.

Le correzioni proposte sono due, da applicare in quest'ordine: una penalità per i nomi di battesimo incompatibili e, solo dopo, un blocking per coppia di genitori.

---

## Dati

Le trascrizioni dei registri provengono dal sito di **Ben van Rijswijk** ([benvanrijswijk.com](https://www.benvanrijswijk.com/fontigenealogiche.htm)), che ha fotografato e indicizzato i registri degli archivi parrocchiali della diocesi di Reggio Calabria-Bova. **I dati non sono inclusi nel repository**: il crawler li scarica dalla fonte originale. Chi riutilizza il codice è tenuto a rispettare le condizioni d'uso del sito.

---

## Autore

Antonio Giovanni Schiavone — Università Roma Tre

## Licenza

<!-- Da definire: ad esempio MIT per il codice. -->
