// The first-run page, also reached through "Change server...". The address is checked by the
// main process (window.reemail.connect), which loads the server in this window when it is one.

const MESSAGES = {
  unreachable: 'Could not reach that address. Check the address and your network connection, then try again.',
  not_reemail: 'That address answered, but it is not a reemail server. Check the address and try again.',
};

const form = document.getElementById('form');
const input = document.getElementById('address');
const tip = document.getElementById('tip');
const go = document.getElementById('go');
const lgGo = document.getElementById('lg-go');
const lgBack = document.getElementById('lg-back');

// The address in use, when there is one: this page was opened with "Change server...".
const current = new URLSearchParams(location.search).get('current');
if (current) {
  input.value = current;
  lgBack.hidden = false;
}

function back() {
  window.reemail.back();
}

let busy = false;

function setBusy(on) {
  busy = on;
  go.disabled = on;
  lgGo.disabled = on;
  input.readOnly = on;
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy) return;
  const address = input.value.trim();
  if (!address) {
    input.focus();
    return;
  }
  setBusy(true);
  tip.classList.remove('err');
  tip.textContent = 'Connecting';
  let result;
  try {
    result = await window.reemail.connect(address);
  } catch (err) {
    // A fault in the app, not in the address: show it rather than wait forever.
    setBusy(false);
    tip.classList.add('err');
    tip.textContent = err.message;
    throw err;
  }
  // On success the main process has already started loading the server in this window.
  if (result.ok) return;
  setBusy(false);
  tip.classList.add('err');
  tip.textContent = MESSAGES[result.reason];
  input.focus();
  input.select();
});

lgBack.addEventListener('click', back);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && current && !busy) back();
});

input.focus();
if (current) input.select();
