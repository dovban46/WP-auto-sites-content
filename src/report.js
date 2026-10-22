import ExcelJS from 'exceljs';

const COLUMNS = [
  { header: '№', key: 'n', width: 5 },
  { header: 'Сайт', key: 'site', width: 34 },
  { header: 'Статус', key: 'status', width: 12 },
  { header: 'Етап помилки', key: 'step', width: 18 },
  { header: 'Помилка', key: 'error', width: 60 },
  { header: 'H1', key: 'title', width: 46 },
  { header: 'Тема', key: 'theme', width: 26 },
  { header: 'Фото (URL)', key: 'imageUrl', width: 50 },
  { header: 'Збережено в адмінці', key: 'saved', width: 20 },
  { header: 'Заголовок на сайті', key: 'frontTitle', width: 18 },
  { header: 'Текст на сайті', key: 'frontText', width: 15 },
  { header: 'Фото на сайті', key: 'frontImage', width: 15 },
  { header: 'Файл тексту', key: 'textFile', width: 28 },
  { header: 'Скріншот', key: 'screenshot', width: 40 },
  { header: 'Час, с', key: 'seconds', width: 9 },
  { header: 'Примітки', key: 'notes', width: 44 },
];

const mark = (v) => (v === true ? 'так' : v === false ? 'НІ' : '');

export async function writeReport(results, file) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Звіт', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = COLUMNS;
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE7E6E6' } };
  ws.autoFilter = { from: 'A1', to: { row: 1, column: COLUMNS.length } };

  results.forEach((r, i) => {
    const row = ws.addRow({
      n: i + 1,
      site: r.origin,
      status: r.ok ? 'OK' : 'ПОМИЛКА',
      step: r.step || '',
      error: r.error || '',
      title: r.title || '',
      theme: r.theme || '',
      imageUrl: r.imageUrl || '',
      saved: mark(r.saved),
      frontTitle: mark(r.frontTitle),
      frontText: mark(r.frontText),
      frontImage: mark(r.frontImage),
      textFile: r.textFile || '',
      screenshot: r.screenshot || '',
      seconds: r.seconds,
      notes: r.notes || '',
    });
    row.getCell('status').fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: r.ok ? 'FFC6EFCE' : 'FFFFC7CE' },
    };
    row.getCell('status').font = { bold: true, color: { argb: r.ok ? 'FF006100' : 'FF9C0006' } };
    row.getCell('site').value = { text: r.origin, hyperlink: r.origin };
    row.getCell('error').alignment = { wrapText: true, vertical: 'top' };
  });

  await wb.xlsx.writeFile(file);
}
