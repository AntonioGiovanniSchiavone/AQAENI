@echo off
REM =============================================================
REM full_pipeline_v2g.bat — AQAENI pipeline completa (rev D200)
REM
REM Esegue in sequenza:
REM   0. Verifica prerequisiti (container Docker, Node, Postgres)
REM   1. Reset DB (Clean + Gold + RS, Raw intatto)
REM   2. Flyway migrations (V001-V021 + R__)
REM   3. Ingest (parser, file HTML gia' scaricati)
REM   3b. R__populate_geography post-ingest (FIX L3 D197)
REM   4. Cleaner v3
REM   5. Populate features ER (2 run per fix birth_year)
REM   6. Resolver dry-run su Armo
REM   7. Resolver ITERAZIONE 1 (family signal parziale)
REM   8. Validate gold iter1
REM   9. Build family units iter1
REM  10. Reset Gold preservando family_unit
REM       + FIX L2: pre-pulizia (NULL,NULL) e doppio assert
REM  10b. Resolver ITERAZIONE 2 (family+sibling pieni)
REM  11. Validate gold iter2
REM  12. Build family units iter2
REM  13. Backup pre-RS
REM
REM Uso:
REM   full_pipeline_v2g.bat                    (con pause interattive)
REM   full_pipeline_v2g.bat --skip-verify      (senza pause - notturno)
REM   full_pipeline_v2g.bat --gold-only        (salta ingest+cleaner+features)
REM   full_pipeline_v2g.bat --from-step 4      (riprende da cleaner)
REM   full_pipeline_v2g.bat --from-step 7      (riprende da resolver iter1)
REM   full_pipeline_v2g.bat --from-step 10     (riprende da resolver iter2)
REM   full_pipeline_v2g.bat --from-step 7 --skip-verify
REM
REM Fix incorporati (D197):
REM   L1: gold.reset_gold() v2 azzera clean_person_mention.gold_person_id
REM       (richiede migration V021 applicata)
REM   L2: pre-pulizia family_unit (NULL,NULL) + doppio assert post-step-10
REM   L3: R__populate_geography esplicito post-ingest (step 3b)
REM =============================================================

setlocal enabledelayedexpansion

REM -- Configurazione --
set "LOGDIR=logs"
set "LOGTS=%DATE:~6,4%%DATE:~3,2%%DATE:~0,2%_%TIME:~0,2%%TIME:~3,2%"
set "LOGTS=%LOGTS: =0%"
set "LOGFILE=%LOGDIR%\pipeline_%LOGTS%.log"

set "SKIP_VERIFY=0"
set "GOLD_ONLY=0"
set "FROM_STEP=0"
if /i "%~1"=="--skip-verify" set "SKIP_VERIFY=1"
if /i "%~1"=="--gold-only"   set "GOLD_ONLY=1"
if /i "%~2"=="--skip-verify" set "SKIP_VERIFY=1"
if /i "%~1"=="--from-step"   set "FROM_STEP=%~2"
if /i "%~3"=="--skip-verify" set "SKIP_VERIFY=1"

if not exist "%LOGDIR%" mkdir "%LOGDIR%"

echo.
echo ===========================================================
echo  AQAENI - Pipeline Completa v2g (iterativa, rev D200)
echo  Avvio: %date% %time%
echo  Log:   %LOGFILE%
if "%GOLD_ONLY%"=="1" echo  Modalita': GOLD-ONLY (salta ingest+cleaner+features)
if not "%FROM_STEP%"=="0" echo  Riprende da: STEP %FROM_STEP%
echo ===========================================================
echo.
echo [PIPELINE] Avvio %date% %time% >> "%LOGFILE%"

REM -- STEP 0: Verifica container --
echo [STEP 0] Verifica container PostgreSQL...
docker exec genealogia_postgres psql -U genealogia_user -d genealogia -c "SELECT 1;" > nul 2>&1
if errorlevel 1 (
    echo [ERRORE] Container genealogia_postgres non raggiungibile.
    echo [ERRORE] Avvia Docker Desktop e riprova.
    goto :error
)
echo [STEP 0] OK - Container raggiungibile.
echo.

REM -- Verifica fix L1: reset_gold deve essere la versione v2 --
echo [STEP 0] Verifica fix L1 (reset_gold v2)...
for /f "tokens=*" %%V in ('docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -A -c "SELECT obj_description('gold.reset_gold()'::regprocedure);" 2^>nul') do set "RESET_GOLD_DESC=%%V"
echo !RESET_GOLD_DESC! | findstr /C:"D197 L1" > nul
if errorlevel 1 (
    echo [ERRORE L1] gold.reset_gold^(^) non e' la versione v2 patchata.
    echo [ERRORE L1] Applicare V021__fix_reset_gold.sql prima di rilanciare.
    echo [ERRORE L1] Comando: docker exec -i genealogia_postgres psql -U genealogia_user -d genealogia ^< migrations\V021__fix_reset_gold.sql
    goto :error
)
echo [STEP 0] Fix L1 OK - reset_gold v2 attivo.
echo.

if "%FROM_STEP%"=="3"  goto :step3
if "%FROM_STEP%"=="4"  goto :step4
if "%FROM_STEP%"=="5"  goto :step5
if "%FROM_STEP%"=="6"  goto :step6
if "%FROM_STEP%"=="7"  goto :step7
if "%FROM_STEP%"=="8"  goto :step8
if "%FROM_STEP%"=="9"  goto :step9
if "%FROM_STEP%"=="10" goto :step10
if "%FROM_STEP%"=="11" goto :step11
if "%FROM_STEP%"=="12" goto :step12
if "%FROM_STEP%"=="13" goto :step13

REM -- STEP 1: Reset DB --
echo ----------------------------------------------------------
echo [STEP 1] Reset DB (Clean + Gold + RS, Raw intatto)
echo ----------------------------------------------------------
docker exec genealogia_postgres psql -U genealogia_user -d genealogia -c "SELECT gold.reset_all();"
if errorlevel 1 ( echo [ERRORE] Reset DB fallito. & goto :error )

echo [STEP 1] Verifica conteggi (devono essere tutti 0 tranne raw):
docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -c "SELECT * FROM gold.check_counts();"
echo [STEP 1] Reset completato.
echo.

REM -- STEP 2: Flyway migrations --
echo ----------------------------------------------------------
echo [STEP 2] Flyway migrations (V001-V021 + R__)
echo ----------------------------------------------------------
echo [STEP 2] Flyway - avvio %time% >> "%LOGFILE%"

docker compose up flyway
set "RC=%ERRORLEVEL%"
echo [STEP 2] Flyway exit code: %RC% >> "%LOGFILE%"
if %RC% neq 0 ( echo [ERRORE] Flyway fallito. & goto :error )
echo [STEP 2] Completato.
echo.

if "%GOLD_ONLY%"=="1" goto :step5

:step3
REM -- STEP 3: Ingest --
echo ----------------------------------------------------------
echo [STEP 3] Ingest - Parser HTML (file gia' scaricati, ~15 min)
echo ----------------------------------------------------------
echo [STEP 3] Ingest - avvio %time% >> "%LOGFILE%"

node src/ingest.js --skip-crawl
set "RC=%ERRORLEVEL%"
echo [STEP 3] Ingest exit code: %RC% >> "%LOGFILE%"
if %RC% neq 0 ( echo [ERRORE] Ingest fallito. & goto :error )
echo [STEP 3] Completato.
echo.

REM ========================================================
REM STEP 3b: R__populate_geography post-ingest (FIX L3 D197)
REM Senza questo, geo_place avrebbe solo region=1 perche'
REM R__ inserisce da raw_source che e' vuoto allo step 2.
REM ========================================================
echo ----------------------------------------------------------
echo [STEP 3b] R__populate_geography post-ingest (FIX L3)
echo ----------------------------------------------------------
echo [STEP 3b] Avvio %time% >> "%LOGFILE%"
docker exec -i genealogia_postgres psql -U genealogia_user -d genealogia < migrations\R__populate_geography.sql >> "%LOGFILE%" 2>&1
set "RC=%ERRORLEVEL%"
echo [STEP 3b] R__ exit code: %RC% >> "%LOGFILE%"
if %RC% neq 0 ( echo [ERRORE] R__populate_geography fallita. & goto :error )

echo [STEP 3b] Verifica geo_place:
docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -c "SELECT type || ': ' || COUNT(*) FROM clean.geo_place GROUP BY type ORDER BY type;"

REM Assert: geo_place deve avere almeno 100 entry (atteso 108)
for /f "tokens=*" %%G in ('docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -A -c "SELECT COUNT(*) FROM clean.geo_place;" 2^>nul') do set "GEO_COUNT=%%G"
if %GEO_COUNT% LSS 100 (
    echo [ERRORE L3] geo_place=%GEO_COUNT% - atteso ^>= 100. R__ non ha popolato correttamente.
    goto :error
)
echo [STEP 3b] Completato. geo_place=%GEO_COUNT% entries.
echo.

:step4
REM -- STEP 4: Cleaner v3 --
echo ----------------------------------------------------------
echo [STEP 4] Cleaner v3 (~25 min sul nuovo HW)
echo ----------------------------------------------------------
echo [STEP 4] Cleaner - avvio %time% >> "%LOGFILE%"

node src/cleaner.js
set "RC=%ERRORLEVEL%"
echo [STEP 4] Cleaner exit code: %RC% >> "%LOGFILE%"
if %RC% neq 0 ( echo [ERRORE] Cleaner fallito. & goto :error )

echo.
echo [STEP 4] Verifica locality_normalized e geo_place:
docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -c "SELECT ROUND(100.0*COUNT(locality_normalized)/NULLIF(COUNT(*),0),1) || '%% atti con locality_normalized' FROM clean.clean_act;"
docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -c "SELECT type || ': ' || COUNT(*) FROM clean.geo_place GROUP BY type ORDER BY type;"

REM Assert canonico cleaner: clean_act ~ 2.3M
for /f "tokens=*" %%A in ('docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -A -c "SELECT COUNT(*) FROM clean.clean_act;" 2^>nul') do set "ACT_COUNT=%%A"
echo [STEP 4] clean_act=%ACT_COUNT% ^(atteso ~657.673 - nota: i 2.313.018 del diario sono atti logici nel report cleaner^)
REM Assert su clean_pm che e' la metrica corretta: ~2.303.317 menzioni
for /f "tokens=*" %%M in ('docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -A -c "SELECT COUNT(*) FROM clean.clean_person_mention;" 2^>nul') do set "PM_COUNT=%%M"
echo [STEP 4] clean_pm=%PM_COUNT% ^(atteso ~2.303.317^)
if %PM_COUNT% LSS 2000000 (
    echo [ERRORE] clean_pm=%PM_COUNT% - sotto soglia 2M menzioni. Cleaner interrotto a meta'?
    goto :error
)
echo.

if "%SKIP_VERIFY%"=="0" goto :pause_step4
goto :after_pause_step4
:pause_step4
echo Verifica i valori sopra, poi premi un tasto per continuare
pause > nul
:after_pause_step4
echo [STEP 4] Completato.
echo.

:step5
REM -- STEP 5: Features ER --
echo ----------------------------------------------------------
echo [STEP 5] Populate features ER (~3 min)
echo ----------------------------------------------------------
echo [STEP 5] Features - avvio %time% >> "%LOGFILE%"

node src/populate-features.js
set "RC=%ERRORLEVEL%"
echo [STEP 5] Features exit code: %RC% >> "%LOGFILE%"
if %RC% neq 0 ( echo [ERRORE] Features fallito. & goto :error )

echo [STEP 5b] Secondo run features (fix birth_year_estimated NULL)...
node src/populate-features.js
echo [STEP 5b] Completato.
echo [STEP 5] Completato.
echo.

:step6
REM -- STEP 6: Resolver dry-run --
echo ----------------------------------------------------------
echo [STEP 6] Resolver v2g dry-run su Armo
echo ----------------------------------------------------------

node src/resolver.js --locality armo --dry-run
set "RC=%ERRORLEVEL%"
if %RC% neq 0 ( echo [ERRORE] Resolver dry-run fallito. & goto :error )

if "%SKIP_VERIFY%"=="0" goto :pause_step6
goto :after_pause_step6
:pause_step6
echo.
echo Dry-run completato - controlla merge/rollback/family
echo Premi un tasto per avviare il FULL RUN iterazione 1
pause > nul
:after_pause_step6
echo [STEP 6] Completato.
echo.

REM ===========================================================
REM  ITERAZIONE 1 - family_id non ancora popolato
REM  Il sibling signal e' attivo ma limitato (gold_person_id
REM  dei genitori e' NULL al primo run su gold vuoto).
REM  L'obiettivo e' costruire le family_unit per l'iter 2.
REM ===========================================================

:step7
echo ----------------------------------------------------------
echo [STEP 7] Resolver v2g ITERAZIONE 1 (~90 min sul nuovo HW)
echo ----------------------------------------------------------

for /f "tokens=*" %%C in ('docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -c "SELECT COUNT(*) FROM gold.gold_person;" 2^>nul') do set "GOLD_COUNT=%%C"
set "GOLD_COUNT=%GOLD_COUNT: =%"
if not "%GOLD_COUNT%"=="0" (
    echo.
    echo [WARNING] Gold NON vuoto: %GOLD_COUNT% persone. Rischio dati doppi.
    echo [WARNING] Reset: docker exec genealogia_postgres psql -U genealogia_user -d genealogia -c "SELECT gold.reset_gold();"
    echo.
    if "%SKIP_VERIFY%"=="0" (
        echo Premi un tasto per procedere o CTRL+C per fermare.
        pause > nul
    )
)

echo [STEP 7] Resolver iter1 - avvio %time% >> "%LOGFILE%"
node src/resolver.js
set "RC=%ERRORLEVEL%"
echo [STEP 7] Resolver iter1 exit code: %RC% >> "%LOGFILE%"
if %RC% neq 0 ( echo [ERRORE] Resolver iter1 fallito. & goto :error )
echo [STEP 7] ITERAZIONE 1 completata.
echo.

:step8
echo ----------------------------------------------------------
echo [STEP 8] Validazione Gold - ITERAZIONE 1
echo ----------------------------------------------------------
node src/validate-gold.js
echo [STEP 8] Completato.
echo.

:step9
echo ----------------------------------------------------------
echo [STEP 9] Build family units - ITERAZIONE 1 (~10 min)
echo ----------------------------------------------------------
echo [STEP 9] Family units iter1 - avvio %time% >> "%LOGFILE%"

node src/build-family-units.js
set "RC=%ERRORLEVEL%"
echo [STEP 9] Family units iter1 exit code: %RC% >> "%LOGFILE%"
if %RC% neq 0 ( echo [ERRORE] Build family units iter1 fallito. & goto :error )
echo [STEP 9] ITERAZIONE 1 family units completata.
echo.

REM ===========================================================
REM  ITERAZIONE 2 - family_id e gold_person_id genitori popolati
REM  Sibling signal pienamente attivo su tutte le 156k famiglie.
REM  Hard reject both_parents_different attivo dal primo merge.
REM  Atteso: CHECK5 scende significativamente, CHECK3/4 stabili.
REM ===========================================================

:step10
echo ----------------------------------------------------------
echo [STEP 10] Reset Gold per ITERAZIONE 2 (preserva family_unit)
echo ----------------------------------------------------------
echo [INFO] Usa reset_gold_preserving_family^(^) -- V015 (D152)
echo [INFO] DELETE gold_person rispetta FK ON DELETE SET NULL su family_unit
echo [INFO] family_unit sopravvive con father/mother_person_id = NULL

REM ========================================================
REM FIX L2 D197: pre-pulizia family_unit (NULL,NULL)
REM Senza questo, reset_gold_preserving_family puo' fallire
REM per uq_family_parents constraint quando UPDATE setta
REM mother_person_id=NULL su righe che gia' avevano
REM (father=NULL, mother=NULL) (es. gender_inverted skip).
REM ========================================================
echo [STEP 10] Pre-pulizia family_unit ^(NULL,NULL^) [FIX L2]
docker exec genealogia_postgres psql -U genealogia_user -d genealogia -c "DELETE FROM gold.family_unit WHERE father_person_id IS NULL AND mother_person_id IS NULL;" >> "%LOGFILE%" 2>&1

docker exec genealogia_postgres psql -U genealogia_user -d genealogia -c "SELECT gold.reset_gold_preserving_family();"

REM ========================================================
REM FIX L2 D197: doppio assert post-reset
REM Verifica che gold_person=0 E family_unit > 0.
REM Senza questo, un fallimento di reset_preserving_family
REM lascia gold_person non azzerato e iter2 doppia il Gold.
REM ========================================================
for /f "tokens=*" %%G in ('docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -A -c "SELECT COUNT(*) FROM gold.gold_person;" 2^>nul') do set "GP_COUNT=%%G"
for /f "tokens=*" %%F in ('docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -A -c "SELECT COUNT(*) FROM gold.family_unit;" 2^>nul') do set "FU_COUNT=%%F"

echo [STEP 10] Assert L2: gold_person=%GP_COUNT% family_unit=%FU_COUNT%
if not "%GP_COUNT%"=="0" (
    echo [ERRORE L2] gold_person=%GP_COUNT% - deve essere 0 dopo reset.
    echo [ERRORE L2] Pipeline ibrida, iter2 doppierebbe il Gold. Abort.
    goto :error
)
if "%FU_COUNT%"=="0" (
    echo [ERRORE L2] family_unit=0 - deve essere ^> 0 per preservare.
    echo [ERRORE L2] Bug reset_preserving_family o pre-pulizia troppo aggressiva.
    goto :error
)
echo [STEP 10] Assert L2 OK: gold_person=0 e family_unit=%FU_COUNT%

echo [STEP 10] Verifica stato:
docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -c "SELECT 'gold_person:        ' || COUNT(*) FROM gold.gold_person UNION ALL SELECT 'family_unit:        ' || COUNT(*) FROM gold.family_unit UNION ALL SELECT 'person_family_link: ' || COUNT(*) FROM gold.person_family_link UNION ALL SELECT 'mention NULL gold:  ' || COUNT(*) FROM clean.clean_person_mention WHERE gold_person_id IS NULL;"
echo.

if "%SKIP_VERIFY%"=="0" goto :pause_step10
goto :after_pause_step10
:pause_step10
echo VERIFICA CRITICA:
echo   gold_person         deve essere 0
echo   family_unit         deve essere ~156000  (se 0 = BUG, fermare)
echo   person_family_link  deve essere 0
echo   mention NULL gold   deve essere ~1825306
echo.
echo Premi un tasto per avviare ITERAZIONE 2 o CTRL+C per fermare
pause > nul
:after_pause_step10
echo [STEP 10] Reset Gold completato.
echo.

echo ----------------------------------------------------------
echo [STEP 10b] Resolver ITERAZIONE 2 (~90-120 min sul nuovo HW)
echo            [family+sibling signal pienamente attivi]
echo            [hard reject both_parents_different attivo]
echo ----------------------------------------------------------
echo [STEP 10b] Resolver iter2 - avvio %time% >> "%LOGFILE%"

node src/resolver.js
set "RC=%ERRORLEVEL%"
echo [STEP 10b] Resolver iter2 exit code: %RC% >> "%LOGFILE%"
if %RC% neq 0 ( echo [ERRORE] Resolver iter2 fallito. & goto :error )
echo [STEP 10b] ITERAZIONE 2 completata.
echo.

:step11
echo ----------------------------------------------------------
echo [STEP 11] Validazione Gold - ITERAZIONE 2
echo ----------------------------------------------------------
node src/validate-gold.js
set "RC=%ERRORLEVEL%"
if %RC% neq 0 ( echo [WARNING] Anomalie rilevate - vedi output. )
echo [STEP 11] Completato.
echo.

:step12
echo ----------------------------------------------------------
echo [STEP 12] Build family units - ITERAZIONE 2
echo ----------------------------------------------------------
echo [STEP 12] Family units iter2 - avvio %time% >> "%LOGFILE%"

node src/build-family-units.js
set "RC=%ERRORLEVEL%"
echo [STEP 12] Family units iter2 exit code: %RC% >> "%LOGFILE%"
if %RC% neq 0 ( echo [ERRORE] Build family units iter2 fallito. & goto :error )
echo [STEP 12] ITERAZIONE 2 family units completata.
echo.

REM ========================================================
REM Assert finale post-iter2 (sanity check numeri canonici)
REM ========================================================
for /f "tokens=*" %%P in ('docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -A -c "SELECT COUNT(*) FROM gold.gold_person;" 2^>nul') do set "GP_FINAL=%%P"
for /f "tokens=*" %%R in ('docker exec genealogia_postgres psql -U genealogia_user -d genealogia -t -A -c "SELECT COUNT(*) FROM gold.gold_relation;" 2^>nul') do set "REL_FINAL=%%R"
echo [STEP 12] Numeri finali: gold_person=%GP_FINAL% gold_relation=%REL_FINAL%
echo [STEP 12] Attesi: gold_person ~727.214, gold_relation ~927.400
if %GP_FINAL% GTR 1000000 (
    echo [WARNING] gold_person=%GP_FINAL% sopra 1M - Gold potrebbe essere doppiato!
    echo [WARNING] Verificare manualmente prima di procedere con Louvain.
)

:step13
REM -- STEP 13: Backup pre-RS --
echo ----------------------------------------------------------
echo [STEP 13] Backup DB pre-Louvain (run v2g)
echo ----------------------------------------------------------
docker exec genealogia_postgres pg_dump -U genealogia_user genealogia > "backup_pre_rs_%LOGTS%.sql"
echo [STEP 13] Backup salvato: backup_pre_rs_%LOGTS%.sql
echo.

REM -- Completamento --
echo ===========================================================
echo  PIPELINE v2g COMPLETATA - %date% %time%
echo  Log: %LOGFILE%
echo  gold_person=%GP_FINAL% gold_relation=%REL_FINAL%
echo ===========================================================
echo.
echo Prossimi passi:
echo   1. V018 consolidation: docker exec genealogia_postgres psql -U genealogia_user -d genealogia -c "SELECT gold.consolidate_family_units(10);"
echo   2. Louvain: docker compose --profile rs run --rm python-rs python src/rs/louvain.py
echo   3. Node2Vec: docker compose --profile rs run --rm python-rs python src/rs/node2vec_baseline.py --workers 10 --eval-sample 2000
echo   4. Recommender Standard: docker compose --profile rs run --rm python-rs python src/rs/recommender.py --eval-sample 2000 --bootstrap 1000 --multi-comp --algos all
echo   5. Recommender Robust: docker compose --profile rs run --rm python-rs python src/rs/recommender.py --eval-sample 2000 --bootstrap 1000 --multi-comp --algos all --min-degree 5
echo.
echo [PIPELINE] COMPLETATA %date% %time% >> "%LOGFILE%"
endlocal
goto :EOF

:error
echo.
echo ===========================================================
echo  PIPELINE INTERROTTA - %date% %time%
echo  Log: %LOGFILE%
echo ===========================================================
echo [PIPELINE] INTERROTTA %date% %time% >> "%LOGFILE%"
endlocal
exit /b 1
