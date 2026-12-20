import { Router } from 'express';
import { salesInvoiceController } from '../controllers/salesInvoice.controller.js';

import { protect } from '../../../middlewares/auth.middleware.js';
import { requireActiveSubscription } from '../../../middlewares/subscription.middleware.js';

const router = Router();

router.use(protect);
router.use(requireActiveSubscription);

router.get('/', salesInvoiceController.getInvoices);
router.get('/reports/gst-summary', salesInvoiceController.getGstDocumentSummary);
router.get('/returns', salesInvoiceController.listReturns);
router.get('/returns/:returnId', salesInvoiceController.getReturnById);
router.post('/preview', salesInvoiceController.previewInvoice);
router.get('/attempts/:key', salesInvoiceController.getSaveAttempt);
router.get('/:id', salesInvoiceController.getInvoiceById);
router.post('/', salesInvoiceController.createInvoice);
router.put('/:id', salesInvoiceController.updateInvoice);
router.post('/:id/cancel', salesInvoiceController.cancelInvoice);
router.delete('/:id', salesInvoiceController.deleteInvoice);
router.post('/:id/restore', salesInvoiceController.restoreInvoice);
router.get('/:id/returns', salesInvoiceController.getInvoiceReturns);
router.post('/:id/returns', salesInvoiceController.createReturn);

export default router;
