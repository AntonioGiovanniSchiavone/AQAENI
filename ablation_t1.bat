@echo off
REM ===========================================================
REM ablation_t1.bat (D201 — Integrazione 3 post-consegna)
REM
REM Esegue ablation cumulativa di 6 configurazioni del resolver
REM per separare il contributo del singolo segnale grandparent
REM dal pacchetto V016+V017+gender check.
REM
REM Per ogni configurazione T1.X:
REM   1. Reset Gold completo (gold.reset_gold())
REM   2. Set env var RESOLVER_FEATURE_FLAGS con la config
REM   3. Resolver iter1 (con FF correnti)
REM   4. Build family-units iter1
REM   5. Reset preserving family (V024)
REM   6. Resolver iter2 (con FF correnti, ora family/sibling/godparent attivi se enabled)
REM   7. Build family-units iter2
REM   8. Validate gold
REM   9. INSERT risultato in rs.ablation_results
REM
REM Tempo stimato per config: ~2h (resolver iter1 38min + iter2 49min + step intermedi)
REM Tempo totale: 6 × 2h = 12h
REM
REM Le 6 configurazioni cumulative:
REM   T1.0 baseline               (nessun segnale extra)
REM   T1.1 +geo                   (geo soltanto)
REM   T1.2 +geo,family
REM   T1.3 +geo,family,sibling
REM   T1.4 +geo,family,sibling,godparent
REM   T1.5 +geo,family,sibling,godparent,grandparent  (= baseline canonico v2g)
REM
REM Nota: la config T1.5 dovrebbe riprodurre i numeri canonici del paper
REM       (gold_person ~727k, gold_relation ~927k). Se non lo fa, c'è bug.
REM
REM IMPORTANTE: lo script presuppone che la pipeline baseline (clean_act,
REM clean_pm, geo_place, raw) sia gia' popolata e che le family_unit siano
REM gia' state azzerate. NON tocca Clean ne Raw. Resetta solo Gold tra una
REM config e l'altra.
REM
REM Esecuzione consigliata:
REM   ablation_t1.bat 2^>^&1 ^| tee logs\ablation_t1_log.txt
REM ===========================================================

setlocal enabledelayedexpansion

set "LOGTS=%DATE:~6,4%%DATE:~3,2%%DATE:~0,2%_%TIME:~0,2%%TIME:~3,2%"
set "LOGTS=%LOGTS: =0%"
set "LOG=logs\ablation_t1_%LOGTS%.log"

if not exist logs mkdir logs

echo ===========================================================
echo  ABLATION T1 - Avvio %date% %time%
echo  Log: %LOG%
echo ===========================================================
echo.

REM Verifica prerequisiti
echo [ablation] Verifica prerequisiti...
for /f "tokens=*" %%C in ('docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -A -c "SELECT COUNT(*) FROM clean.clean_act;" 2^>nul') do set "CLEAN_ACT=%%C"
if "%CLEAN_ACT%"=="" (
    echo [ERRORE] Container Postgres non raggiungibile.
    goto :error
)
if %CLEAN_ACT% LSS 600000 (
    echo [ERRORE] clean_act=%CLEAN_ACT% sotto soglia. Esegui prima full_pipeline_v2g.bat
    goto :error
)
echo [ablation] clean_act=%CLEAN_ACT% OK.

for /f "tokens=*" %%G in ('docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -A -c "SELECT COUNT(*) FROM clean.geo_place;" 2^>nul') do set "GEO_COUNT=%%G"
if %GEO_COUNT% LSS 100 (
    echo [ERRORE] geo_place=%GEO_COUNT% sotto soglia. Esegui prima R__populate_geography.sql
    goto :error
)
echo [ablation] geo_place=%GEO_COUNT% OK.

REM Verifica V020 ablation_results esiste
docker exec genealogia_postgres psql -U genealogia_user -d genealogia -c "SELECT 1 FROM rs.ablation_results LIMIT 1;" >nul 2>&1
if errorlevel 1 (
    echo [ERRORE] tabella rs.ablation_results non esiste. Verificare V020.
    goto :error
)
echo [ablation] rs.ablation_results OK.
echo.

REM ============================================================
REM Loop sulle 6 configurazioni
REM
REM Per ogni iterazione: CONFIG_NAME, CONFIG_ORDER, FEATURE_FLAGS
REM ============================================================

call :run_config "T1.0_baseline"          0 "__NONE__"
if errorlevel 1 goto :error

call :run_config "T1.1_geo"               1 "geo"
if errorlevel 1 goto :error

call :run_config "T1.2_geo_family"        2 "geo,family"
if errorlevel 1 goto :error

call :run_config "T1.3_geo_family_sibling" 3 "geo,family,sibling"
if errorlevel 1 goto :error

call :run_config "T1.4_geo_family_sibling_godparent" 4 "geo,family,sibling,godparent"
if errorlevel 1 goto :error

call :run_config "T1.5_all_signals" 5 "geo,family,sibling,godparent,grandparent"
if errorlevel 1 goto :error

echo.
echo ===========================================================
echo  ABLATION T1 COMPLETATA %date% %time%
echo  Log: %LOG%
echo.
echo  Tabella riepilogo:
docker exec genealogia_postgres psql -U genealogia_user -d genealogia -c "SELECT config_order, config_name, n_persons, n_relations, n_family_units, rollback_pct, anomaly_pct, duration_seconds FROM rs.ablation_results ORDER BY config_order;"
echo ===========================================================
endlocal
goto :EOF


REM ============================================================
REM Subroutine: run_config CONFIG_NAME CONFIG_ORDER FEATURE_FLAGS
REM
REM 1) Reset Gold
REM 2) Set RESOLVER_FEATURE_FLAGS env var
REM 3) Resolver iter1
REM 4) Build family-units iter1
REM 5) Reset preserving family
REM 6) Resolver iter2
REM 7) Build family-units iter2
REM 8) Validate gold
REM 9) Insert risultati in rs.ablation_results
REM ============================================================
:run_config
set "CFG_NAME=%~1"
set "CFG_ORDER=%~2"
set "CFG_FLAGS=%~3"
set "CFG_START_TIME=%time%"

REM Clear esplicito di RESOLVER_FEATURE_FLAGS per evitare che residui di config
REM precedente influenzino questa. La set successiva alla riga 164 la imposta correttamente.
set "RESOLVER_FEATURE_FLAGS="

echo ----------------------------------------------------------
echo [ablation] === %CFG_NAME% (order=%CFG_ORDER%) ===
echo [ablation] FEATURE_FLAGS = "%CFG_FLAGS%"
echo [ablation] Avvio: %date% %time%
echo ----------------------------------------------------------

REM Marca inizio config nel log
echo. >> %LOG%
echo === %CFG_NAME% start %time% === >> %LOG%

REM Step 1: Reset Gold completo
echo [ablation] Step 1/9: gold.reset_gold^(^)
docker exec genealogia_postgres psql -U genealogia_user -d genealogia -c "SELECT gold.reset_gold();" >> %LOG% 2>&1
if errorlevel 1 ( echo [ERRORE] Reset Gold fallito su %CFG_NAME% & exit /b 1 )

REM Step 2: Set env var RESOLVER_FEATURE_FLAGS per i prossimi run di node
REM        Il valore "__NONE__" e' un sentinel per T1.0 baseline (zero segnali),
REM        necessario perche' Windows cmd non distingue "set VAR=" (rimuove)
REM        da "set VAR=" (stringa vuota) — entrambi danno process.env.VAR===undefined.
REM        Il resolver.js gestisce il sentinel in modo esplicito.

REM Step 3: Resolver iter1 con FF
echo [ablation] Step 2/9: Resolver iter1 (RESOLVER_FEATURE_FLAGS="%CFG_FLAGS%")
set "RESOLVER_FEATURE_FLAGS=%CFG_FLAGS%"
node src/resolver.js >> %LOG% 2>&1
if errorlevel 1 ( echo [ERRORE] Resolver iter1 fallito su %CFG_NAME% & exit /b 1 )

REM Step 4: Build family-units iter1
echo [ablation] Step 3/9: Build family-units iter1
node src/build-family-units.js >> %LOG% 2>&1
if errorlevel 1 ( echo [ERRORE] Build family iter1 fallito su %CFG_NAME% & exit /b 1 )

REM Step 5: Reset preserving family (per iter2)
echo [ablation] Step 4/9: Reset preserving family (V024)
REM Pre-pulizia family_unit (NULL,NULL) per evitare uq_family_parents collision
docker exec genealogia_postgres psql -U genealogia_user -d genealogia -c "DELETE FROM gold.family_unit WHERE father_person_id IS NULL AND mother_person_id IS NULL;" >> %LOG% 2>&1
docker exec genealogia_postgres psql -U genealogia_user -d genealogia -c "SELECT gold.reset_gold_preserving_family();" >> %LOG% 2>&1

REM Verifica double-assert L2
for /f "tokens=*" %%G in ('docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -A -c "SELECT COUNT(*) FROM gold.gold_person;" 2^>nul') do set "GP_TMP=%%G"
for /f "tokens=*" %%F in ('docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -A -c "SELECT COUNT(*) FROM gold.family_unit;" 2^>nul') do set "FU_TMP=%%F"
if not "%GP_TMP%"=="0" ( echo [ERRORE L2] gold_person=%GP_TMP% non azzerato su %CFG_NAME% & exit /b 1 )
if "%FU_TMP%"=="0" ( echo [ERRORE L2] family_unit=0 su %CFG_NAME% & exit /b 1 )
echo [ablation]   Assert L2 OK: gold_person=0, family_unit=%FU_TMP%

REM Step 6: Resolver iter2 con FF (le stesse di iter1)
echo [ablation] Step 5/9: Resolver iter2
node src/resolver.js >> %LOG% 2>&1
if errorlevel 1 ( echo [ERRORE] Resolver iter2 fallito su %CFG_NAME% & exit /b 1 )

REM Step 7: Build family-units iter2
echo [ablation] Step 6/9: Build family-units iter2
node src/build-family-units.js >> %LOG% 2>&1
if errorlevel 1 ( echo [ERRORE] Build family iter2 fallito su %CFG_NAME% & exit /b 1 )

REM Step 8: Validate gold
echo [ablation] Step 7/9: Validate gold
node src/validate-gold.js >> %LOG% 2>&1
REM (non blocchiamo su errori validate, e' diagnostico)

REM Step 9: Estrai metriche e INSERT in rs.ablation_results
echo [ablation] Step 8/9: Estrazione metriche
for /f "tokens=*" %%P in ('docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -A -c "SELECT COUNT(*) FROM gold.gold_person;" 2^>nul') do set "N_PERSONS=%%P"
for /f "tokens=*" %%R in ('docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -A -c "SELECT COUNT(*) FROM gold.gold_relation;" 2^>nul') do set "N_RELATIONS=%%R"
for /f "tokens=*" %%F in ('docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -A -c "SELECT COUNT(*) FROM gold.family_unit;" 2^>nul') do set "N_FAMILY=%%F"

REM CHECK5 / anomaly_pct: persone con sia padri che madri multipli distinti.
REM Query identica alla logica di validate-gold.js CHECK 5.
REM Salvata in file temporaneo per evitare escape Windows dei caratteri ^> e quote nidificate.
echo SELECT ROUND(100.0 * COUNT(*) FILTER (WHERE n_fathers ^> 1 AND n_mothers ^> 1) / NULLIF(COUNT(*),0), 2) FROM (SELECT gold_person_id, COUNT(DISTINCT father_name_last) AS n_fathers, COUNT(DISTINCT mother_name_last) AS n_mothers FROM clean.clean_person_mention WHERE gold_person_id IS NOT NULL GROUP BY gold_person_id) s; > tmp_anomaly_query.sql
for /f "tokens=*" %%A in ('docker exec -i genealogia_postgres psql -U genealogia_user -d genealogia -t -A ^< tmp_anomaly_query.sql 2^>nul') do set "ANOMALY=%%A"
del tmp_anomaly_query.sql 2>nul
if "%ANOMALY%"=="" set "ANOMALY=NULL"

REM cluster_size_max: dimensione del cluster (gold_person) con più menzioni assegnate.
echo SELECT MAX(c) FROM (SELECT COUNT(*) AS c FROM clean.clean_person_mention WHERE gold_person_id IS NOT NULL GROUP BY gold_person_id) s; > tmp_cluster_query.sql
for /f "tokens=*" %%M in ('docker exec -i genealogia_postgres psql -U genealogia_user -d genealogia -t -A ^< tmp_cluster_query.sql 2^>nul') do set "CLUSTER_MAX=%%M"
del tmp_cluster_query.sql 2>nul
if "%CLUSTER_MAX%"=="" set "CLUSTER_MAX=NULL"

REM rollback_pct: percentuale di coppie rolled-back rispetto a (merge+rollback)
echo SELECT ROUND(100.0 * COUNT(*) FILTER (WHERE match_type='rollback') / NULLIF(COUNT(*),0), 2) FROM gold.gold_match_evidence WHERE match_type IN ('merge','rollback'); > tmp_rollback_query.sql
for /f "tokens=*" %%K in ('docker exec -i genealogia_postgres psql -U genealogia_user -d genealogia -t -A ^< tmp_rollback_query.sql 2^>nul') do set "ROLLBACK_PCT=%%K"
del tmp_rollback_query.sql 2>nul
if "%ROLLBACK_PCT%"=="" set "ROLLBACK_PCT=NULL"

echo [ablation]   n_persons=%N_PERSONS%, n_relations=%N_RELATIONS%, n_family=%N_FAMILY%
echo [ablation]   anomaly_pct=%ANOMALY%, cluster_max=%CLUSTER_MAX%, rollback_pct=%ROLLBACK_PCT%

REM Step 9: INSERT in rs.ablation_results
REM features_enabled come PostgreSQL text array: '{geo,family}'
REM Sentinel __NONE__ corrisponde ad array vuoto '{}'
echo [ablation] Step 9/9: INSERT in rs.ablation_results
if "%CFG_FLAGS%"=="__NONE__" (
    set "FF_ARRAY={}"
) else (
    set "FF_ARRAY={%CFG_FLAGS%}"
)
docker exec genealogia_postgres psql -U genealogia_user -d genealogia -c "INSERT INTO rs.ablation_results (config_name, config_order, features_enabled, n_persons, n_relations, n_family_units, cluster_size_max, anomaly_pct, rollback_pct, notes) VALUES ('%CFG_NAME%', %CFG_ORDER%, '!FF_ARRAY!'::text[], %N_PERSONS%, %N_RELATIONS%, %N_FAMILY%, %CLUSTER_MAX%, %ANOMALY%, %ROLLBACK_PCT%, '{\"feature_flags_raw\":\"%CFG_FLAGS%\",\"start_time\":\"%CFG_START_TIME%\",\"end_time\":\"%time%\"}'::jsonb) ON CONFLICT (config_name) DO UPDATE SET n_persons=EXCLUDED.n_persons, n_relations=EXCLUDED.n_relations, n_family_units=EXCLUDED.n_family_units, cluster_size_max=EXCLUDED.cluster_size_max, anomaly_pct=EXCLUDED.anomaly_pct, rollback_pct=EXCLUDED.rollback_pct, notes=EXCLUDED.notes;" >> %LOG% 2>&1
if errorlevel 1 ( echo [ERRORE] INSERT ablation_results fallita su %CFG_NAME% & exit /b 1 )

echo [ablation] === %CFG_NAME% COMPLETATA ===
echo.
exit /b 0


:error
echo.
echo ===========================================================
echo  ABLATION T1 INTERROTTA - %date% %time%
echo  Log: %LOG%
echo ===========================================================
endlocal
exit /b 1
