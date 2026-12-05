// Fonts offered by name; "Default" is the workbook's own (drawn in the app's font).
export const fonts = ['Arial', 'Calibri', 'Cambria', 'Courier New', 'Georgia', 'Helvetica', 'Times New Roman', 'Trebuchet MS', 'Verdana']

export const sizes = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 36, 48]

// Number formats offered in the toolbar and Format > Number: [code, name, example].
export const formats = [
  ['general', 'Automatic', ''],
  ['#,##0.00', 'Number', '1,000.12'],
  ['0%', 'Percent', '10%'],
  ['0.00%', 'Percent (0.00)', '10.12%'],
  ['"€"#,##0.00', 'Euro', '€1,000.12'],
  ['"$"#,##0.00', 'Dollar', '$1,000.12'],
  ['"£"#,##0.00', 'Pound', '£1,000.12'],
  ['dd/mm/yyyy', 'Date', '26/11/2026'],
  ['yyyy-mm-dd', 'Date (ISO)', '2026-11-26'],
  ['hh:mm', 'Time', '15:59'],
]

// typedCurrency reads a number typed with a pound sign (£12.50, -£1,200),
// which the engine would keep as text: it reads dollar and euro amounts
// itself, but not pounds. Returns the plain number and the pound format,
// or null.
export function typedCurrency(text) {
  const m = /^\s*(-?)\s*£\s*(-?)(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d*\.?\d+)\s*$/.exec(text)
  if (!m || (m[1] && m[2])) return null
  return { value: m[1] + m[2] + m[3].replace(/,/g, ''), format: formats.find(([, , example]) => example.startsWith('£'))[0] }
}
