# Pre-transcribed mark schemes

Each `*.json` file here is a transcription of a **Featured Paper** mark scheme,
keyed by the paper's `id` from [`client/src/data/featuredPapers.ts`](../../../client/src/data/featuredPapers.ts).

The app reads these through `GET /api/mark-schemes/:id` and skips the on-demand
"parse mark scheme" AI call whenever a featured paper is opened. This keeps the
featured papers instant and avoids re-prompting the model on every visit.

## Source of the text

The default source is the PDF's own embedded text layer, extracted with
`pdftotext -layout`. That is the exact text published by the exam board, so it
is both complete and free of OCR mistakes. No API key or network quota is
needed — only the PDF download.

If a mark scheme were ever published as a scanned image with no text layer, the
script reports it and you can regenerate that paper with the Kilo vision model:

```bash
npm run transcribe:mark-schemes:ai -- --only=<paper-id>
```

## Regenerating

Run from `server/`:

```bash
npm run transcribe:mark-schemes            # only missing files
npm run transcribe:mark-schemes -- --force # redo everything
npm run transcribe:mark-schemes -- --only=bio-2024-1h,chem-2024-1h
npm run validate:mark-schemes              # validate stored files only
npm run verify:mark-schemes                # re-check against the PDF text layer
```

Every file is validated before it is written: page count, non-empty pages,
question/part numbers, mark allocations, and refusal messages are all checked.
Where the PDF has a text layer, the stored text is also compared against it
word-for-word and rejected if recall drops below 85%. A paper that fails
validation is reported and exits non-zero.

The optional `--ai` path uses `KILO_MODEL` (`particle-ai/particle-1:free`) and
transcribes page images. Set `TRANSCRIBE_CONCURRENCY` (default `3`),
`TRANSCRIBE_BATCH_SIZE` (pages per request, default `1`), and
`TRANSCRIBE_MIN_INTERVAL_MS` to pace requests against a free-tier rate limit.
