# Writes the demo story's Office attachments (server/demo/*.docx, *.xlsx,
# *.pptx, *.csv): the files the seed's mails carry, so a visitor can open a
# Word file in Docs, a workbook (with formulas and a chart) in Sheets, and see
# a presentation and a CSV as cards. Our own content, nothing to license. The
# output is the same bytes on every run (fixed document dates, zip entries
# rewritten with a fixed time), so running it again shows no change unless
# the content did. Run it again after changing one:
#
#   python3 -m venv /tmp/demo-venv --clear
#   /tmp/demo-venv/bin/pip install python-docx openpyxl python-pptx
#   /tmp/demo-venv/bin/python web/scripts/demo-office.py
#
# The PDF, the screenshot and the photo are drawn by demo-attachments.cjs.
import csv
import datetime
import io
import os
import re
import zipfile

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Pt, RGBColor
from openpyxl import Workbook
from openpyxl.chart import BarChart, LineChart, Reference
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.dml.color import RGBColor as PptColor
from pptx.enum.chart import XL_CHART_TYPE, XL_LEGEND_POSITION
from pptx.util import Emu, Inches
from pptx.util import Pt as PptPt

OUT = os.path.join(os.path.dirname(__file__), '../../server/demo')
WHEN = datetime.datetime(2026, 11, 20, 9, 0, 0)
INK, ACCENT, SOFT, MUTED = '2B1408', 'FF5A1F', 'FFE6DA', '8A6453'

# The pilots, shared by the workbook, the CSV and the deck: workshop, town,
# trade, people, active planners, jobs a week, weeks in the pilot.
PILOTS = [
    ('Hale & Co', 'Bristol', 'Joinery', 24, 19, 61, 14),
    ('Shah & Daughters Upholstery', 'Leicester', 'Upholstery', 9, 7, 38, 13),
    ('Okafor Joinery', 'Leeds', 'Joinery', 14, 9, 44, 6),
    ('Nowak Ceramics', 'Norwich', 'Ceramics', 5, 4, 22, 4),
    ('Lindqvist Signs', 'Glasgow', 'Sign making', 8, 6, 51, 12),
    ('Brightline Print', 'London', 'Print', 17, 11, 96, 10),
    ('Ferris Metalwork', 'Sheffield', 'Metalwork', 11, 6, 27, 9),
    ('Moss & Thread', 'Bath', 'Upholstery', 4, 3, 17, 11),
    ('Arden Frames', 'Birmingham', 'Framing', 6, 5, 58, 8),
    ('Coastline Canvas', 'Plymouth', 'Canvas & sails', 7, 5, 19, 7),
    ('Penrose Kitchens', 'Cardiff', 'Joinery', 19, 12, 33, 12),
    ('Weft & Warp', 'Manchester', 'Weaving', 3, 3, 12, 13),
    ('Harlow Glass', 'York', 'Glass', 6, 4, 29, 5),
    ('Tidewater Boats', 'Falmouth', 'Boat building', 12, 6, 9, 10),
]


def fixed_zip(data):
    """The same archive with every entry and document date set to WHEN (the
    libraries stamp the time of saving), so runs are byte-identical. A chart's
    embedded workbook is an archive of its own."""
    src = zipfile.ZipFile(io.BytesIO(data))
    out = io.BytesIO()
    stamp = WHEN.strftime('%Y-%m-%dT%H:%M:%SZ').encode()
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
        for info in src.infolist():
            body = src.read(info.filename)
            if info.filename.endswith('.xlsx'):
                body = fixed_zip(body)
            if info.filename == 'docProps/core.xml':
                body = re.sub(rb'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ', stamp, body)
            fixed = zipfile.ZipInfo(info.filename, date_time=WHEN.timetuple()[:6])
            fixed.compress_type = zipfile.ZIP_DEFLATED
            fixed.external_attr = 0o644 << 16
            z.writestr(fixed, body)
    return out.getvalue()


def save(name, doc):
    buf = io.BytesIO()
    doc.save(buf)
    with open(os.path.join(OUT, name), 'wb') as f:
        f.write(fixed_zip(buf.getvalue()))
    print(name)


def props(p, title):
    p.title, p.last_modified_by = title, 'Analytical Engines'
    if hasattr(p, 'creator'):  # openpyxl
        p.creator = 'Analytical Engines'
    else:
        p.author = 'Analytical Engines'
    p.created, p.modified, p.revision = WHEN, WHEN, 1


# --- release notes (Word) --------------------------------------------------

def shade(cell, fill):
    pr = cell._tc.get_or_add_tcPr()
    sh = OxmlElement('w:shd')
    sh.set(qn('w:val'), 'clear')
    sh.set(qn('w:color'), 'auto')
    sh.set(qn('w:fill'), fill)
    pr.append(sh)


def release_notes():
    d = Document()
    props(d.core_properties, 'Loom 1.0 release candidate 2')
    d.styles['Normal'].font.name = 'Calibri'
    d.styles['Normal'].font.size = Pt(11)
    d.add_heading('Loom 1.0, release candidate 2', 1)
    p = d.add_paragraph()
    p.add_run('On staging since Thursday. ').bold = True
    p.add_run('This is the build we mean to ship on launch day unless the review on Wednesday finds a blocker. Everything below can be tried on ')
    r = p.add_run('staging.loom.example')
    r.font.name = 'Consolas'
    p.add_run(' with the usual pilot logins.')

    d.add_heading('What is new since rc1', 2)
    d.add_heading('Guided import from a spreadsheet', 3)
    d.add_paragraph('Upload a CSV or Excel file of open jobs and Loom matches the columns to customer, job, bench and promised date. '
                    'Columns it cannot place are shown side by side with a sample of their values, so the matching takes seconds.')
    for t in ['Tested with the Shah & Daughters order list: 140 jobs, 2 columns matched by hand, 48 seconds end to end.',
              'Dates written as 03/12, 3 Dec and 2026-12-03 are all read correctly.',
              'Nothing is saved until you press Import, and an import can be undone for 24 hours.']:
        d.add_paragraph(t, style='List Bullet')
    d.add_heading('Late jobs push the bench', 3)
    p = d.add_paragraph('When a job runs late, every job after it on the same bench moves with it, and the jobs that now miss their promised date turn ')
    r = p.add_run('red')
    r.bold, r.font.color.rgb = True, RGBColor(0xDC, 0x26, 0x26)
    p.add_run('. The customer can be told from the warning itself.')
    d.add_heading('Tablet view', 3)
    p = d.add_paragraph('Tapping a job no longer zooms the page. ')
    p.add_run('Thanks to Hale & Co for the report.').italic = True

    d.add_heading('Test results', 2)
    rows = [('Area', 'Cases', 'Passed', 'Notes'),
            ('Import', '38', '38', 'Including Priya\'s file'),
            ('Planner', '64', '63', 'One flaky drag test on Safari'),
            ('Tablet', '21', '21', 'iPad and two Android tablets'),
            ('Mail summaries', '12', '11', 'Times shown in UTC (known issue)'),
            ('Total', '135', '133', '98.5%')]
    t = d.add_table(rows=len(rows), cols=4)
    t.style = 'Table Grid'
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    for i, row in enumerate(rows):
        for j, v in enumerate(row):
            c = t.cell(i, j)
            c.text = v
            run = c.paragraphs[0].runs[0]
            if i == 0 or i == len(rows) - 1:
                run.bold = True
            if i == 0:
                shade(c, SOFT.upper())
            if j in (1, 2):
                c.paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.RIGHT

    d.add_heading('Known issue', 2)
    p = d.add_paragraph()
    p.add_run('The weekly summary mail shows times in UTC. ').bold = True
    p.add_run('The fix is written and in review; it will be in 1.0. Until then the times in that mail are one hour early for workshops in the UK during summer time.')

    d.add_heading('Before launch', 2)
    for t in ['Go through rc2 together on Wednesday at 14:00, with the release checklist.',
              'Grace: fix the flaky Safari drag test.',
              'Ada: approve the import screens for the webinar demo.']:
        d.add_paragraph(t, style='List Number')
    d.add_paragraph('Grace Hopper, Analytical Engines').alignment = WD_ALIGN_PARAGRAPH.RIGHT
    save('rc2-release-notes.docx', d)


# --- pilot usage and pricing (Excel) ----------------------------------------

def pilot_workbook():
    wb = Workbook()
    props(wb.properties, 'Pilot usage and pricing')
    head = Font(bold=True, color='FFFFFF')
    fill = PatternFill('solid', fgColor=ACCENT)
    thin = Side(style='thin', color='F1CDBB')
    money = '"£"#,##0'  # quoted, as Excel writes it

    def header(row):
        for c in row:
            c.font, c.fill, c.alignment = head, fill, Alignment(horizontal='center', vertical='center', wrap_text=True)

    def bold(row, top=False):
        # Only cells with something in them: an empty styled cell is still a
        # cell, and some readers show it as 0.
        for c in row:
            if c.value is not None:
                c.font = Font(bold=True)
                if top:
                    c.border = Border(top=thin)

    # A chart's series sit next to its labels: a reader that takes the
    # chart's whole area then draws exactly these columns.
    ws = wb.active
    ws.title = 'Pilots'
    ws.append(['Workshop', 'People', 'Active planners', 'Share active', 'Jobs a week', 'Weeks in pilot', 'Town', 'Trade'])
    for name, town, trade, people, active, jobs, weeks in PILOTS:
        ws.append([name, people, active, None, jobs, weeks, town, trade])
    n = len(PILOTS) + 1
    for r in range(2, n + 1):
        ws.cell(r, 4, f'=C{r}/B{r}').number_format = '0%'
    ws.append(['Total', f'=SUM(B2:B{n})', f'=SUM(C2:C{n})', f'=C{n + 1}/B{n + 1}', f'=SUM(E2:E{n})'])
    ws.append(['Median', f'=MEDIAN(B2:B{n})', f'=MEDIAN(C2:C{n})', None, f'=MEDIAN(E2:E{n})', f'=MEDIAN(F2:F{n})'])
    ws.cell(n + 1, 4).number_format = '0%'
    header(ws[1])
    ws.row_dimensions[1].height = 32
    bold(ws[n + 1], top=True)
    bold(ws[n + 2])
    for col, w in zip('ABCDEFGH', [30, 9, 10, 9, 9, 9, 13, 15]):
        ws.column_dimensions[col].width = w
    ws.freeze_panes = 'A2'
    chart = BarChart()
    chart.type = 'bar'
    chart.title = 'People and active planners per workshop'
    chart.add_data(Reference(ws, min_col=2, max_col=3, min_row=1, max_row=n), titles_from_data=True)
    chart.set_categories(Reference(ws, min_col=1, min_row=2, max_row=n))
    chart.legend.position = 'b'
    chart.height, chart.width = 11, 16
    ws.add_chart(chart, 'J2')

    wk = wb.create_sheet('Weekly use')
    wk.append(['Week', 'Jobs planned', 'Workshops', 'Late jobs caught early', 'Hours replanning saved'])
    weekly = [(1, 112, 4, 3, 6), (2, 190, 6, 7, 11), (3, 260, 8, 9, 17), (4, 301, 9, 12, 21), (5, 352, 10, 11, 24),
              (6, 398, 11, 15, 29), (7, 431, 12, 14, 31), (8, 455, 12, 17, 34), (9, 489, 13, 19, 37), (10, 502, 13, 18, 39),
              (11, 547, 14, 22, 43), (12, 561, 14, 21, 44)]
    for w in weekly:
        wk.append(list(w))
    m = len(weekly) + 1
    wk.append(['Total', f'=SUM(B2:B{m})', None, f'=SUM(D2:D{m})', f'=SUM(E2:E{m})'])
    header(wk[1])
    wk.row_dimensions[1].height = 32
    bold(wk[m + 1], top=True)
    for col, w in zip('ABCDE', [8, 11, 11, 14, 14]):
        wk.column_dimensions[col].width = w
    line = LineChart()
    line.title = 'Jobs planned each week'
    line.y_axis.title = 'Jobs'
    line.x_axis.title = 'Week of the pilot'
    line.x_axis.axPos = 'b'  # openpyxl puts both axes on the left, and the title with them
    line.add_data(Reference(wk, min_col=2, min_row=1, max_row=m), titles_from_data=True)
    line.set_categories(Reference(wk, min_col=1, min_row=2, max_row=m))
    line.legend = None
    line.height, line.width = 8, 15
    wk.add_chart(line, 'G2')

    pr = wb.create_sheet('Pricing')
    pr['A1'], pr['A1'].font = 'Launch pricing: £29 or £39 per workshop per month', Font(bold=True, size=14)
    pr.append([])
    pr.append(['Assumption', 'Value'])
    pr.append(['Workshops paying after one year', 180])
    pr.append(['Share paying a year up front', 0.35])
    pr.append(['Months free when paying a year up front', 2])
    pr.append(['Conversion at £29, from this week\'s trials', 0.42])
    pr.append(['Conversion at £39, from this week\'s trials', 0.31])
    pr['B5'].number_format = pr['B7'].number_format = pr['B8'].number_format = '0%'
    pr.append([])
    pr.append(['Price', '£29', '£39'])
    pr.append(['Price per month', 29, 39])
    pr.append(['Workshops (scaled by conversion)', '=ROUND($B$4*B7/$B$7,0)', '=ROUND($B$4*B8/$B$7,0)'])
    pr.append(['Monthly payers', '=ROUND(B12*(1-$B$5),0)', '=ROUND(C12*(1-$B$5),0)'])
    pr.append(['Yearly payers', '=B12-B13', '=C12-C13'])
    pr.append(['Revenue in a year', '=B13*B11*12+B14*B11*(12-$B$6)', '=C13*C11*12+C14*C11*(12-$B$6)'])
    pr.append(['Revenue per workshop', '=B15/B12', '=C15/C12'])
    pr.append(['Difference (£39 − £29)', None, '=C15-B15'])
    for c in ('B11', 'C11', 'B15', 'C15', 'B16', 'C16', 'C17'):
        pr[c].number_format = money
    for row in (3, 10):
        for c in pr[row]:
            if c.value is not None:
                c.font, c.fill = head, fill
    bold(pr[15])
    bold(pr[17])
    pr.column_dimensions['A'].width = 44
    pr.column_dimensions['B'].width = 12
    pr.column_dimensions['C'].width = 12
    pr['A19'] = 'Pilots that said, unasked, they would pay £39: Hale & Co and Brightline Print.'
    pr['A19'].font = Font(italic=True, color=MUTED)
    save('pilot-usage.xlsx', wb)


# --- the import test file (CSV) ---------------------------------------------

def import_csv():
    customers = ['Hotel Marlowe', 'K. Patel', 'The Green Man', 'J. & S. Doyle', 'Leicester Playhouse', 'A. Okonjo',
                 'Café Rosa', 'M. Fitzgerald', 'St Martin\'s School', 'R. Kowalski', 'Harbour Dental', 'E. Lindgren']
    jobs = ['Wing chair', 'Sofa, 3 seat', 'Banquette', 'Footstools x4', 'Headboard', 'Dining chairs x6', 'Ottoman',
            'Window seat', 'Chaise longue', 'Cushions x20', 'Theatre seats x12', 'Bench seat']
    fabrics = ['Linen, oat', 'Velvet, teal', 'Wool, charcoal', 'Leather, tan', 'Cotton, stripe', 'Boucle, cream']
    benches = ['Upholstery 1', 'Upholstery 2', 'Sewing', 'Cutting table', 'Finishing']
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator='\r\n')
    w.writerow(['Ref', 'Customer', 'Job', 'Fabric', 'Bench', 'Promised', 'Deposit (£)', 'Dad\'s code'])
    day0 = datetime.date(2026, 12, 1)
    for i in range(140):
        promised = day0 + datetime.timedelta(days=(i * 37) % 60)
        style = i % 3
        date = promised.strftime('%d/%m/%Y') if style == 0 else promised.strftime('%-d %b') if style == 1 else promised.isoformat()
        w.writerow([f'SD-{2611 + i}', customers[(i * 7) % len(customers)], jobs[(i * 5) % len(jobs)], fabrics[(i * 11) % len(fabrics)],
                    benches[(i * 3) % len(benches)], date, 40 + (i * 53) % 260, ['A', 'B', 'BX', 'C', ''][i % 5]])
    with open(os.path.join(OUT, 'shah-orders.csv'), 'w', newline='', encoding='utf-8') as f:
        f.write(buf.getvalue())
    print('shah-orders.csv')


# --- the webinar deck (PowerPoint) ------------------------------------------

def webinar_deck():
    prs = Presentation()
    props(prs.core_properties, 'Loom launch webinar')
    prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)
    ink, accent, muted = PptColor.from_string(INK), PptColor.from_string(ACCENT), PptColor.from_string(MUTED)

    def text(slide, s, x, y, w, h, size, bold=False, color=ink):
        tf = slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h)).text_frame
        tf.word_wrap = True
        lines = s if isinstance(s, list) else [s]
        for i, line in enumerate(lines):
            para = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
            run = para.add_run()
            run.text = line
            run.font.size, run.font.bold, run.font.color.rgb = PptPt(size), bold, color
            para.space_after = PptPt(size * 0.5)
        return tf

    def slide(title):
        s = prs.slides.add_slide(prs.slide_layouts[6])
        bar = s.shapes.add_shape(1, 0, 0, prs.slide_width, Inches(0.18))
        bar.fill.solid()
        bar.fill.fore_color.rgb = accent
        bar.line.fill.background()
        if title:
            text(s, title, 0.7, 0.5, 12, 1, 34, True)
        return s

    s = slide(None)
    text(s, 'Loom', 0.9, 2.2, 11, 1.4, 80, True)
    text(s, 'The production planner for workshops that build to order', 0.9, 3.7, 11, 0.8, 26, color=muted)
    text(s, 'Launch webinar for the Guild of Furniture Makers · Ada Lovelace and Grace Hopper', 0.9, 6.2, 11, 0.5, 16, color=muted)

    s = slide('The whiteboard problem')
    text(s, ['A job runs late on Tuesday.', 'Three more jobs on that bench quietly slip.',
             'The customer finds out first, by ringing you.'], 0.9, 1.9, 6, 4, 26)
    text(s, '“We used to find out a job was late when the customer rang. Now we see it on Monday and ring them first.”',
         7.4, 2.0, 5.2, 3, 22, color=muted)
    text(s, 'Priya Shah, Shah & Daughters Upholstery', 7.4, 4.6, 5.2, 0.5, 14, True, muted)

    s = slide('One live plan for every bench')
    s.shapes.add_picture(os.path.join(OUT, 'loom-planner.png'), Inches(0.9), Inches(1.6), width=Inches(11.5))

    s = slide('Fourteen pilots, twelve weeks')
    data = CategoryChartData()
    data.categories = [f'Wk {w}' for w in range(1, 13)]
    data.add_series('Jobs planned', (112, 190, 260, 301, 352, 398, 431, 455, 489, 502, 547, 561))
    gf = s.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(0.9), Inches(1.6), Inches(7.4), Inches(5.3), data)
    ch = gf.chart
    ch.has_legend = False
    ch.plots[0].series[0].format.fill.solid()
    ch.plots[0].series[0].format.fill.fore_color.rgb = accent
    ch.value_axis.has_major_gridlines = False
    rows = [('Measure', 'Pilot'), ('Workshops', '14'), ('Median active planners', '6'), ('Late jobs caught early', '168'),
            ('Hours of replanning saved', '336')]
    tb = s.shapes.add_table(len(rows), 2, Inches(8.7), Inches(2.0), Inches(4), Inches(2.8)).table
    for i, (a, b) in enumerate(rows):
        tb.cell(i, 0).text, tb.cell(i, 1).text = a, b
        for c in (tb.cell(i, 0), tb.cell(i, 1)):
            c.text_frame.paragraphs[0].runs[0].font.size = PptPt(15)

    s = slide('What it costs')
    text(s, ['One plan per workshop, billed monthly', 'Pay for a year up front: two months free',
             '30-day trial, no card needed', 'Hosted in Europe'], 0.9, 1.9, 7, 4, 26)
    text(s, 'Price to be confirmed at Monday\'s review', 0.9, 5.8, 7, 0.6, 16, color=muted)

    s = slide('Live: your orders in the planner')
    text(s, ['Import Priya\'s spreadsheet: 140 jobs in under a minute', 'Make one job late and watch the bench move',
             'Tell the customer from the warning', 'Questions'], 0.9, 1.9, 11, 4, 26)
    for sl in prs.slides:
        sl.notes_slide.notes_text_frame.text = 'Ten minutes of slides in all, then the live demo.'
    save('loom-webinar.pptx', prs)


if __name__ == '__main__':
    release_notes()
    pilot_workbook()
    import_csv()
    webinar_deck()
