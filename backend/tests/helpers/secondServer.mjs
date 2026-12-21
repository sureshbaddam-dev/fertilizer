/** Runs as its own process: receives bills from the test and saves them all at once, like a second server. */
import { connectTestDb, mongoose } from './testEnv.mjs';

await import('../../src/app.js');
const { salesInvoiceService } = await import('../../src/modules/sales/services/salesInvoice.service.js');
await connectTestDb({ reset: false });
process.on('message', async ({ bills, userId }) => {
  const results = await Promise.allSettled(bills.map((b) => salesInvoiceService.createInvoice(b, new mongoose.Types.ObjectId(userId))));
  process.send(results.map((r) => (r.status === 'fulfilled' ? { number: r.value.invoice.invoiceNumber } : { error: r.reason.message })));
});
process.send('ready');
