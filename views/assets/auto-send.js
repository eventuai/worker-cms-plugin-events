(function () {
  'use strict';
  if (document.documentElement.dataset.autoSendBound) return;
  document.documentElement.dataset.autoSendBound = '1';

  // The guest filter only hides rows, so the server cannot see it. Submit the
  // guests on screen; `formdata` fires when the POST body is built.
  document.addEventListener('formdata', function (event) {
    var form = event.target;
    if (!form || !form.matches || !form.matches('[data-auto-send-form]')) return;
    var ids = Array.prototype.filter.call(
      document.querySelectorAll('[data-table-filter="guests"] tr[data-guest-row]'),
      function (row) { return !row.hidden; }
    ).map(function (row) { return row.getAttribute('data-guest-row'); });
    event.formData.set('guest_ids', ids.join(','));
  });
}());
