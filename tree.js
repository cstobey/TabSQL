// tree.js — entry point; imports all modules then boots
'use strict';

import { load, loadTags } from './js/render.js';
import { onPush } from './js/db-api.js';
import { applyChanges } from './js/patch.js';
import { syncFocusState } from './js/focus.js';
import { loadQuickQueries, loadSqlSchema, runSQL, sqlQuickEl, sqlEditor } from './js/sql-panel.js';
import { loadTheme, buildColorGrid, loadDateFormat } from './js/config.js';
import './js/events.js';
import './js/tags.js';
import './js/actions-cfg.js';

onPush(applyChanges, load);
Promise.all([loadDateFormat(), syncFocusState(), loadTags()]).catch(console.error).finally(load);

loadQuickQueries().then(() => {
  const first = sqlQuickEl.options[1];
  if (first?.dataset.sql) {
    sqlEditor.value = first.dataset.sql;
    runSQL(first.dataset.sql);
  }
});

loadSqlSchema().catch(console.error);

loadTheme().then(theme => buildColorGrid(theme)).catch(console.error);
