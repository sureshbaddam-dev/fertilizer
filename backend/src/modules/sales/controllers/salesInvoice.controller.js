import { salesInvoiceService } from '../services/salesInvoice.service.js';
import { salesReturnService } from '../services/salesReturn.service.js';
import { sendSuccess } from '../../../common/apiResponse.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';

export const salesInvoiceController = {
  async createReturn(req, res, next) {
    try {
      const creditNote = await salesReturnService.createReturn(req.params.id, req.body, req.user._id);
      return sendSuccess(res, 'Credit note created successfully', { creditNote }, HTTP_STATUS.CREATED);
    } catch (err) {
      next(err);
    }
  },

  async getInvoiceReturns(req, res, next) {
    try {
      const creditNotes = await salesReturnService.getReturnsForInvoice(req.params.id, req.user._id);
      return sendSuccess(res, 'Credit notes retrieved successfully', { creditNotes }, HTTP_STATUS.OK);
    } catch (err) {
      next(err);
    }
  },

  async listReturns(req, res, next) {
    try {
      const data = await salesReturnService.listReturns(req.query, req.user._id);
      return sendSuccess(res, 'Credit notes retrieved successfully', data, HTTP_STATUS.OK);
    } catch (err) {
      next(err);
    }
  },

  async getReturnById(req, res, next) {
    try {
      const creditNote = await salesReturnService.getReturnById(req.params.returnId, req.user._id);
      return sendSuccess(res, 'Credit note retrieved successfully', { creditNote }, HTTP_STATUS.OK);
    } catch (err) {
      next(err);
    }
  },

  async getInvoices(req, res, next) {
    try {
      const userId = req.user._id;
      const data = await salesInvoiceService.getAllInvoices(req.query, userId);
      return sendSuccess(res, 'Sales invoices retrieved successfully', data, HTTP_STATUS.OK);
    } catch (err) {
      next(err);
    }
  },

  async getInvoiceById(req, res, next) {
    try {
      const userId = req.user._id;
      const data = await salesInvoiceService.getInvoiceById(req.params.id, userId);
      return sendSuccess(res, 'Sales invoice details retrieved successfully', data, HTTP_STATUS.OK);
    } catch (err) {
      next(err);
    }
  },

  async createInvoice(req, res, next) {
    try {
      const userId = req.user._id;
      const data = await salesInvoiceService.createInvoice(req.body, userId);
      return sendSuccess(res, 'Invoice created successfully', data, HTTP_STATUS.CREATED);
    } catch (err) {
      // The shared error handler logs it with the request ID, keeps billing messages (stock, limits,
      // validation) and replaces anything unexpected, such as a database error, with a safe message
      return next(err);
    }
  },

  // Read only: whether an earlier attempt to save a bill went through although its reply was lost
  async getSaveAttempt(req, res, next) {
    try {
      const data = await salesInvoiceService.findSaveAttempt(req.params.key, req.user._id);
      return sendSuccess(res, 'Bill save attempt checked', data, HTTP_STATUS.OK);
    } catch (err) {
      return next(err);
    }
  },

  async previewInvoice(req, res, next) {
    try {
      const userId = req.user._id;
      const data = await salesInvoiceService.previewInvoice(req.body, userId);
      return sendSuccess(res, 'Invoice preview generated successfully', data, HTTP_STATUS.OK);
    } catch (err) {
      return next(err);
    }
  },

  async deleteInvoice(req, res, next) {
    try {
      const userId = req.user._id;
      const reason = req.body?.reason || req.query?.reason || 'Invoice deleted/cancelled by user';
      const result = await salesInvoiceService.deleteInvoice(req.params.id, userId, reason);
      return sendSuccess(res, result.message, result, HTTP_STATUS.OK);
    } catch (err) {
      next(err);
    }
  },

  async cancelInvoice(req, res, next) {
    try {
      const userId = req.user._id;
      const { reason } = req.body || {};
      const result = await salesInvoiceService.cancelInvoice(req.params.id, userId, reason);
      return sendSuccess(res, result.message, result, HTTP_STATUS.OK);
    } catch (err) {
      next(err);
    }
  },

  async getGstDocumentSummary(req, res, next) {
    try {
      const userId = req.user._id;
      const summary = await salesInvoiceService.getGstDocumentSummary(userId, req.query);
      return sendSuccess(res, 'GST document summary retrieved successfully', summary, HTTP_STATUS.OK);
    } catch (err) {
      next(err);
    }
  },

  async updateInvoice(req, res, next) {
    try {
      const userId = req.user._id;
      const data = await salesInvoiceService.updateInvoice(req.params.id, req.body, userId);
      return sendSuccess(res, 'Sales invoice updated successfully', data, HTTP_STATUS.OK);
    } catch (err) {
      return next(err);
    }
  },

  async restoreInvoice(req, res, next) {
    try {
      const userId = req.user._id;
      const result = await salesInvoiceService.restoreInvoice(req.params.id, userId);
      return sendSuccess(res, result.message, result.invoice, HTTP_STATUS.OK);
    } catch (err) {
      return next(err);
    }
  },
};
