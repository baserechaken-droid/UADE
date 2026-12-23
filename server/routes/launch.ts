import fs from 'node:fs';
import os from 'node:os';
import { Router, type RequestHandler } from 'express';
import {
  appendFeedbackItem,
  collectUserDataExport,
  deleteUserWorkspaceData,
  getQuotaAndCostSummary,
  readFeedbackItems,
} from '../account.js';
import { getRecentIssueLogs, logEvent } from '../logger.js';
import { UADE_STATE_DIR, WORKSPACE_ROOT } from '../sandbox.js';
import { sanitizeClientError } from '../security.js';

export interface HealthAndLaunchRouterOptions {
  requireAdmin: RequestHandler;
  cleanupUserLiveSessions: (uid: string) => void;
  getLiveCounts: () => { runs: number; terminals: number; debuggers: number };
}

export function createPublicHealthRouter(): Router {
  const router = Router();
  const bootTime = Date.now();

  router.get('/healthz', (_req, res) => {
    res.json({ ok: true, uptimeSec: Math.floor((Date.now() - bootTime) / 1000) });
  });

  router.get('/readyz', (_req, res) => {
    try {
      fs.mkdirSync(WORKSPACE_ROOT, { recursive: true });
      fs.mkdirSync(UADE_STATE_DIR, { recursive: true });
      fs.accessSync(WORKSPACE_ROOT, fs.constants.R_OK | fs.constants.W_OK);
      const memFreeMb = Math.round(os.freemem() / (1024 * 1024));
      res.json({
        ok: true,
        checks: {
          workspaceWritable: true,
          stateWritable: true,
          freeMemMb: memFreeMb,
        },
      });
    } catch (err) {
      res.status(503).json({
        ok: false,
        error: sanitizeClientError(err),
      });
    }
  });

  return router;
}

export function createLaunchApiRouter(opts: HealthAndLaunchRouterOptions): Router {
  const router = Router();

  // Current user's quota & transparent cost summary
  router.get('/account/quotas', (req, res) => {
    try {
      res.json(getQuotaAndCostSummary(req.authUser!.uid));
    } catch (err) {
      res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  // Full user data export (JSON download)
  router.get('/account/export', (req, res) => {
    try {
      const uid = req.authUser!.uid;
      const payload = collectUserDataExport(uid);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="uade-account-export.json"');
      res.send(JSON.stringify(payload, null, 2));
    } catch (err) {
      res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  // Account workspace deletion (in-app & web delete-account flow)
  router.delete('/account', (req, res) => {
    try {
      const uid = req.authUser!.uid;
      const confirm = String(req.body?.confirm || req.query.confirm || '').trim();
      if (confirm !== 'DELETE') {
        return res.status(400).json({ error: 'Type DELETE to confirm permanent account data removal.' });
      }
      opts.cleanupUserLiveSessions(uid);
      const result = deleteUserWorkspaceData(uid);
      logEvent('info', 'account_workspace_deleted', { uid, meta: result });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  // In-app feedback / bug reporting
  router.post('/feedback', (req, res) => {
    try {
      const item = appendFeedbackItem({
        uid: req.authUser!.uid,
        category: String(req.body?.category || 'other'),
        message: String(req.body?.message || ''),
        route: req.body?.route ? String(req.body.route) : undefined,
      });
      logEvent('info', 'feedback_submitted', { uid: req.authUser!.uid, meta: { category: item.category } });
      res.status(201).json({ ok: true, id: item.id, createdAt: item.createdAt });
    } catch (err) {
      res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  // Admin overview (quotas, cost model, feedback, recent error logs)
  router.get('/admin/overview', opts.requireAdmin, (_req, res) => {
    try {
      res.json({
        ...getQuotaAndCostSummary(),
        live: opts.getLiveCounts(),
        feedback: readFeedbackItems().slice(-50).reverse(),
        recentIssues: getRecentIssueLogs(40),
      });
    } catch (err) {
      res.status(500).json({ error: sanitizeClientError(err) });
    }
  });

  return router;
}
