'use strict';

const { Router } = require('express');
const { listChannels, saveChannel, deleteChannel, listMachines, saveMachine } = require('../services/intakeConfiguration');

module.exports = function createIntakeConfigurationRouter({ db, requireAnyRole }) {
  const router = Router();
  function action(run) {
    return (req, res) => {
      res.set('Cache-Control', 'no-store');
      try { res.json(run(req)); }
      catch (error) { res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'שמירת ההגדרה נכשלה' }); }
    };
  }
  router.get('/intake/configuration', requireAnyRole(['admin']), action(() => ({ channels: listChannels(db), machines: listMachines(db, true) })));
  router.post('/intake/configuration/channels', requireAnyRole(['admin']), action(req => saveChannel(db, null, req.body || {})));
  router.patch('/intake/configuration/channels/:id', requireAnyRole(['admin']), action(req => saveChannel(db, Number(req.params.id), req.body || {})));
  router.delete('/intake/configuration/channels/:id', requireAnyRole(['admin']), action(req => {
    deleteChannel(db, Number(req.params.id));
    return { deleted: true };
  }));
  router.post('/intake/configuration/machines', requireAnyRole(['admin']), action(req => saveMachine(db, null, req.body || {})));
  router.patch('/intake/configuration/machines/:id', requireAnyRole(['admin']), action(req => saveMachine(db, Number(req.params.id), req.body || {})));
  return router;
};

module.exports.manifest = {
  id: 'intake-configuration', label: 'הגדרות קליטה וייצור', screens: ['intake-settings.html'],
  access: { default: 'hidden', roles: { admin: 'edit' } },
  consumes: [{ table: 'machines' }], produces: [{ table: 'intake_channels' }, { table: 'intake_machine_profiles' }],
};
