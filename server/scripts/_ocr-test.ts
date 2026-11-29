import 'dotenv/config';
import sharp from 'sharp';
import { pdf } from 'pdf-to-img';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { generateText } from 'ai';

const MODEL = process.env.KILO_MODEL || 'particle-ai/particle-1:free';

async function main() {
  const kilo = createOpenRouter({
    apiKey: process.env.KILO_API_KEY,
    baseUrl: 'https://api.kilo.ai/api/gateway',
  });

  const doc = await pdf('/tmp/opencode/corbett.pdf', { scale: 2.5 });
  console.log(`pages: ${doc.length}`);
  const page = Number(process.argv[2] || 1);
  const png = await doc.getPage(page);
  await doc.destroy();
  const jpeg = await sharp(png)
    .resize({ width: 1600, withoutEnlargement: true })
    .jpeg({ quality: 90 })
    .toBuffer();

  const res = await generateText({
    model: kilo(MODEL),
    temperature: 0,
    maxOutputTokens: 4000,
    system:
      'You are a precise OCR and document transcription engine. Transcribe ALL visible text from the page image exactly. ' +
      'Preserve question numbers, part numbers, mark allocations, bullet points, and table structure. ' +
      'Do not summarise, paraphrase, explain, or omit content. Return only the transcribed text.',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', image: `data:image/jpeg;base64,${jpeg.toString('base64')}` },
          { type: 'text', text: `Transcribe every word of this page (page ${page}).` },
        ],
      },
    ],
  });

  console.log(`--- page ${page} (${res.text.length} chars) ---`);
  console.log(res.text);
}

main().catch((error) => {
  const status = (error as any)?.statusCode;
  console.error('FAILED', status ? `HTTP ${status}` : '', (error as Error).message);
  process.exit(1);
});
