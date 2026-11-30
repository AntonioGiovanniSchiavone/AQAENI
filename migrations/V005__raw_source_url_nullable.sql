-- V005__raw_source_url_nullable.sql
-- La colonna url in raw_source era NOT NULL ma il parser opera
-- su file già scaricati senza conoscere l'URL di origine.
-- L'URL viene popolato dal crawler — non è disponibile in fase di parsing.

ALTER TABLE raw.raw_source
  ALTER COLUMN url DROP NOT NULL;
