(function () {
  'use strict';
  if (document.documentElement.dataset.copyRsvpBound) return;
  document.documentElement.dataset.copyRsvpBound = '1';
  document.addEventListener('submit', async function (event) {
    var form = event.target;
    if (!form || !form.matches || !form.matches('[data-copy-rsvp-form]')) return;
    event.preventDefault();
    if (form.dataset.copyPending) return;
    form.dataset.copyPending = '1';
    var button = form.querySelector('button[type="submit"]');
    var status = form.querySelector('[data-copy-rsvp-status]');
    button.disabled = true;
    status.textContent = '';
    var previous = form.querySelector('[data-rsvp-link-value]');
    if (previous) previous.remove();
    try {
      var response = await fetch(form.action, { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' }, body: new FormData(form) });
      var result = await response.json().catch(function () { return { error: form.dataset.error }; });
      if (!response.ok || !result.url) throw new Error(result.error || form.dataset.error);
      var url = new URL(result.url);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(form.dataset.error);
      try {
        if (!navigator.clipboard) throw new Error('Clipboard unavailable');
        await navigator.clipboard.writeText(result.url);
        status.textContent = form.dataset.copied;
      } catch (_) {
        var input = document.createElement('input');
        input.type = 'text';
        input.readOnly = true;
        input.value = result.url;
        input.setAttribute('data-rsvp-link-value', '');
        input.setAttribute('aria-label', form.dataset.copyManually);
        input.className = 'block w-full mt-2 px-3 py-2 border border-gray-300 rounded-lg text-sm';
        form.appendChild(input);
        input.focus();
        input.select();
        status.textContent = form.dataset.copyManually;
      }
    } catch (error) {
      status.textContent = error.message || form.dataset.error;
    } finally {
      delete form.dataset.copyPending;
      button.disabled = false;
    }
  });
}());
