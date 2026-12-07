---
name: data-analysis
description: Analyze an uploaded CSV or Excel file — profile the data, answer the question with exact numbers, show the method, chart it and export results.
category: Documents & data
---
# Data analysis (CSV / XLSX)

Use this when the owner uploads tabular data and asks a question about it.

## Steps

1. **Find and read the file.** `list_chat_uploads` gives the upload's id; `read_chat_upload` returns its text (CSV as-is, XLSX extracted sheet by sheet). Page through a large file with `offset` / `limit` until you have all of it — say so if you only read part.
2. **Profile before answering.** Report rows and columns, what each column means, units, the date range, missing or odd values (blanks, "N/A", duplicates, mixed formats, outliers). Note anything that changes the answer.
3. **Restate the question as a calculation** ("average order value by month = sum of order totals ÷ number of orders, per calendar month") and confirm it matches what the owner asked.
4. **Compute exactly.** Show the method and the intermediate numbers so they can be checked. For more than a few hundred rows, or anything beyond sums, counts and averages, do not compute by hand: if this run has a terminal, write and run a short script; otherwise say the result is approximate and explain why.
5. **Present the answer first**, then a small table of the key figures, then caveats (data quality, assumptions).
6. **Visualise when it helps.** A trend, a ranking or a share reads better as a chart: emit a ```chart block (see the chart-from-data skill for the format).
7. **Export on request** with `create_document` as `.xlsx` (`sheets`: the cleaned data plus a Summary sheet) or `.csv`.

## Quality bar

- Every number in the answer can be traced to the data and the stated method.
- Missing or excluded rows are counted and mentioned.
- Correlation is never presented as cause.
