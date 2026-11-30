/**
 * parser.test.js — Test unitari per parser.js
 * Usa Node.js built-in test runner (node --test)
 * Esegui: node --test src/parser.test.js
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseFilename, parseHtmlFile } from './parser.js';

// ────────────────────────────────────────────────────────────────────────────
// parseFilename
// ────────────────────────────────────────────────────────────────────────────

describe('parseFilename — grammatica standard', () => {

  it('matrimoni semplice', () => {
    const r = parseFilename('Arasì_matrimoni_1597-1661.html');
    assert.equal(r.locality_raw, 'Arasì');
    assert.equal(r.act_type, 'marriage');
    assert.equal(r.year_start, 1597);
    assert.equal(r.year_end, 1661);
    assert.equal(r.filename_unparsed, false);
    assert.equal(r.parish_raw, null);
    assert.equal(r.is_index, false);
  });

  it('battesimi con parrocchia', () => {
    const r = parseFilename('Arasì_par__S_M__del_Populo_battesimi_1777-1780.html');
    assert.equal(r.locality_raw, 'Arasì');
    assert.equal(r.act_type, 'baptism');
    assert.ok(r.parish_raw && r.parish_raw.includes('S M'));
  });

  it('Indice → is_index true', () => {
    const r = parseFilename('Indice_Armo_matrimoni_1810-1865.html');
    assert.equal(r.is_index, true);
    assert.equal(r.locality_raw, 'Armo');
    assert.equal(r.act_type, 'marriage');
  });

  it('processetti', () => {
    const r = parseFilename('Cardeto_Processetti_1824-1865.html');
    assert.equal(r.act_type, 'pre_marriage');
  });

  it('catasto onciario', () => {
    const r = parseFilename('Bovalino_Catasto_Onciario_1745.html');
    assert.equal(r.act_type, 'fiscal_census');
    assert.equal(r.year_start, 1745);
    assert.equal(r.year_end, null);
  });

  it('cresime case insensitive', () => {
    const r = parseFilename('Arasì_Cresime_1603-1662.html');
    assert.equal(r.act_type, 'confirmation');
  });
});

describe('parseFilename — grammatica fusa (anomali)', () => {

  it('bivongicresime — fusione senza separatori', () => {
    const r = parseFilename('bivongicresime1876-1948.htm');
    assert.equal(r.locality_raw, 'bivongi');
    assert.equal(r.act_type, 'confirmation');
    assert.equal(r.year_start, 1876);
    assert.equal(r.filename_unparsed, false);
  });

  it('reggionati con suffisso alfabetico', () => {
    const r = parseFilename('reggionati1866-1875ad.htm');
    assert.equal(r.act_type, 'birth_index');
    assert.equal(r.filename_part, 'ad');
  });

  it('reggionati mp', () => {
    const r = parseFilename('reggionati1866-1875mp.htm');
    assert.equal(r.filename_part, 'mp');
  });
});

describe('parseFilename — fallback D27', () => {

  it('filename completamente non parsabile → filename_unparsed', () => {
    const r = parseFilename('Clerici_al_sinodo_del_1709.html');
    assert.equal(r.filename_unparsed, true);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// parseHtmlFile — celle e struttura
// ────────────────────────────────────────────────────────────────────────────

describe('parseHtmlFile — estrazione celle base', () => {

  it('tabella matrimoni semplice 3 righe', () => {
    const html = `<html><body><table border="1">
      <tr><td><p><font size="2">……=non c'è</font></p></td></tr>
      <tr><td><p><font size="2"><b>Data</b></font></p></td>
          <td><p><font size="2"><b>Sposo</b></font></p></td>
          <td><p><font size="2"><b>Sposa</b></font></p></td>
          <td><p><font size="2"><b>Genitori sposo</b></font></p></td>
          <td><p><font size="2"><b>Genitori sposa</b></font></p></td>
          <td><p><font size="2"><b>Testimoni</b></font></p></td>
          <td><p><font size="2"><b>Particolarità</b></font></p></td>
      </tr>
      <tr><td><p><br></p></td><td><p><br></p></td><td><p><br></p></td>
          <td><p><br></p></td><td><p><br></p></td><td><p><br></p></td><td><p><br></p></td>
      </tr>
      <tr><td><p><font size="2">1597-03-15</font></p></td>
          <td><p><font size="2">Branca, Giovanni</font></p></td>
          <td><p><font size="2">Caridi, Maria</font></p></td>
          <td><p><font size="2">Branca, Pietro<br>Mosolina, Antonella</font></p></td>
          <td><p><font size="2">Caridi, Giuseppe<br>Ruffa, Caterina</font></p></td>
          <td><p><font size="2">Sorace, Rocco<br>Ferrante, Filippo</font></p></td>
          <td><p><font size="2">|</font></p></td>
      </tr>
    </table></body></html>`;

    const { sourceMeta, tables } = parseHtmlFile('Arasì_matrimoni_1597-1661.html', html);

    assert.equal(sourceMeta.act_type, 'marriage');
    assert.equal(tables.length, 1);
    assert.equal(tables[0].rows.length, 1);

    const row = tables[0].rows[0];
    // Data
    assert.equal(row.raw_cells[0].value, '1597-03-15');
    // <br> convertito in " | "
    assert.equal(row.raw_cells[3].value, 'Branca, Pietro | Mosolina, Antonella');
    // Cella vuota "|" → NULL (D9)
    assert.equal(row.raw_cells[6].value, null);
  });

  it('cella con solo <br> → NULL (D9)', () => {
    const html = `<html><body><table border="1">
      <tr>
        <td><p><font size="2"><b>Data</b></font></p></td>
        <td><p><font size="2"><b>Defunto</b></font></p></td>
        <td><p><font size="2"><b>Socio di</b></font></p></td>
        <td><p><font size="2"><b>Età</b></font></p></td>
        <td><p><font size="2"><b>Padre</b></font></p></td>
        <td><p><font size="2"><b>Madre</b></font></p></td>
        <td><p><font size="2"><b>Particolarità</b></font></p></td>
      </tr>
      <tr>
        <td><p><font size="2">1782-01-10</font></p></td>
        <td><p><font size="2">Polimeno, Rocco</font></p></td>
        <td><p><br></p></td>
        <td><p><font size="2">8g</font></p></td>
        <td><p><font size="2">Polimeno, Pietro</font></p></td>
        <td><p><font size="2">Votano, Maria</font></p></td>
        <td><p><br></p></td>
      </tr>
    </table></body></html>`;

    const { tables } = parseHtmlFile('Arasì_defunti_1782-1791.html', html);
    const row = tables[0].rows[0];
    assert.equal(row.raw_cells[2].value, null);  // Socio di → NULL
    assert.equal(row.raw_cells[6].value, null);  // Particolarità → NULL
    assert.equal(row.raw_cells[3].value, '8g');  // Età con unità
  });

  it('testo in blu → is_blue = true (D13)', () => {
    const html = `<html><body><table border="1">
      <tr>
        <td><p><font size="2"><b>Data</b></font></p></td>
        <td><p><font size="2"><b>Sposo</b></font></p></td>
        <td><p><font size="2"><b>Sposa</b></font></p></td>
        <td><p><font size="2"><b>Genitori sposo</b></font></p></td>
        <td><p><font size="2"><b>Genitori sposa</b></font></p></td>
        <td><p><font size="2"><b>Testimoni</b></font></p></td>
        <td><p><font size="2"><b>Particolarità</b></font></p></td>
      </tr>
      <tr>
        <td><p><font size="2">1600-05-20</font></p></td>
        <td><p><font color="#0000ff" size="2">Sorace, Antonio</font></p></td>
        <td><p><font size="2">Caridi, Francesca</font></p></td>
        <td><p><font size="2">|</font></p></td>
        <td><p><font size="2">|</font></p></td>
        <td><p><font size="2">|</font></p></td>
        <td><p><font size="2">|</font></p></td>
      </tr>
    </table></body></html>`;

    const { tables } = parseHtmlFile('Arasì_matrimoni_1597-1661.html', html);
    const row = tables[0].rows[0];
    assert.equal(row.raw_cells[1].is_blue, true);   // Sposo in blu
    assert.equal(row.raw_cells[2].is_blue, false);  // Sposa normale
  });

  it('header in posizione variabile — Armo legenda su 2 righe (D17)', () => {
    const html = `<html><body><table border="1">
      <tr><td colspan="5"><p>……=non c'è</p></td></tr>
      <tr><td colspan="5"><p>----=illeggibile</p></td></tr>
      <tr>
        <td><b>Data battesimo</b></td>
        <td><b>Padre</b></td>
        <td><b>Madre</b></td>
        <td><b>Bambino</b></td>
        <td><b>Padrino/Madrina e particolarità</b></td>
      </tr>
      <tr>
        <td>1632-04-01</td>
        <td>Megalizzi, Giorgio</td>
        <td>Cuzzola, Anna</td>
        <td>Francesco</td>
        <td>Nn</td>
      </tr>
    </table></body></html>`;

    // Header non è alla riga 1 ma alla riga 2 — deve essere rilevato comunque
    const { tables } = parseHtmlFile('Armo_Battesimi_1632-1723.html', html);
    assert.equal(tables.length, 1);
    assert.equal(tables[0].header[0], 'Data battesimo');
    assert.equal(tables[0].header[3], 'Bambino');  // D20 — keyword "Bambino"
    assert.equal(tables[0].rows.length, 1);
  });

  it('file senza header (D25) — lista sinodo', () => {
    const html = `<html><body><table border="1">
      <tr><td>Foti, Antonino</td><td>Pievano</td></tr>
      <tr><td>Caridi, Rocco</td><td>Curato</td></tr>
      <tr><td>Polimeno, Giuseppe</td><td>Diacono</td></tr>
    </table></body></html>`;

    const { tables } = parseHtmlFile('Clerici_al_sinodo_del_1709.html', html);
    assert.equal(tables.length, 1);
    assert.equal(tables[0].no_header, true);
    assert.equal(tables[0].rows.length, 3);
  });

  it('processetti — doppia sotto-tabella (D24)', () => {
    const html = `<html><body><table border="1">
      <tr>
        <td><b>Data nascità dello/a sposo/a</b></td>
        <td><b>Padre</b></td>
        <td><b>Madre</b></td>
        <td><b>Bambino/a - Sposo/a</b></td>
        <td><b>Anno del matrimonio</b></td>
      </tr>
      <tr>
        <td>1800-03-12</td>
        <td>Caridi, Antonio</td>
        <td>Branca, Maria</td>
        <td>Giuseppe</td>
        <td>1829</td>
      </tr>
      <tr><td><br></td><td><br></td><td><br></td><td><br></td><td><br></td></tr>
      <tr>
        <td><b>Data della morte</b></td>
        <td><b>Defunto</b></td>
        <td><b>Età</b></td>
        <td><b>Padre</b></td>
        <td><b>Madre</b></td>
        <td><b>Sposo/a</b></td>
        <td><b>Anno del matrimonio, relazione e domicilio</b></td>
      </tr>
      <tr>
        <td>1815-07-04</td>
        <td>Caridi, Antonio</td>
        <td>75</td>
        <td>|</td>
        <td>|</td>
        <td>Branca, Giuseppe</td>
        <td>1829, padre dello sposo S.Salvatore</td>
      </tr>
    </table></body></html>`;

    const { tables } = parseHtmlFile('Cardeto_Processetti_1824-1865.html', html);
    assert.equal(tables.length, 2);
    assert.equal(tables[0].col_count, 5);
    assert.equal(tables[1].col_count, 7);
    assert.equal(tables[0].rows.length, 1);
    assert.equal(tables[1].rows.length, 1);
  });

  it('nota del clerico (D31) → non finisce in rows', () => {
    const html = `<html><body><table border="1">
      <tr>
        <td><b>Data cresima</b></td>
        <td><b>Cresimato</b></td>
        <td><b>Padre</b></td>
        <td><b>Madre</b></td>
        <td><b>Padrino/Madrina e particolarità</b></td>
      </tr>
      <tr>
        <td>1595</td>
        <td>Liquali tutti scritti da Me clerico Antonino Foti ascendino alla somma di quattrocento vinti nove tanto mascoli quanto femmine ----- nro 429</td>
      </tr>
      <tr>
        <td>1595-03-10</td>
        <td>Polimeno, Giovanni</td>
        <td>Polimeno, Rocco</td>
        <td>Votano, Caterina</td>
        <td>Caridi, Antonio</td>
      </tr>
    </table></body></html>`;

    const { tables, notes } = parseHtmlFile('fiumarasmimmacolatacresime1595-1801.htm', html);
    assert.equal(tables[0].rows.length, 1);   // solo la riga normale
    assert.equal(notes.length, 1);             // nota catturata
    assert.ok(notes[0].includes('Antonino Foti'));
  });
});

console.log('\n✓ Test parser.js completati\n');
