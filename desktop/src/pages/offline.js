// Shown instead of a blank window when the saved server cannot be reached.

const MESSAGES = {
  unreachable: 'Could not reach that address. Check the address and your network connection, then try again.',
  not_reemail: 'That address answered, but it is not a reemail server. Check the address and try again.',
};

const params = new URLSearchParams(location.search);
const address = params.get('address');
const say = document.getElementById('say');
const retry = document.getElementById('retry');
const change = document.getElementById('change');

document.getElementById('where').textContent = address;
say.textContent = MESSAGES[params.get('reason')];

let busy = false;

async function tryAgain() {
  if (busy) return;
  busy = true;
  retry.disabled = true;
  say.textContent = 'Connecting';
  let result;
  try {
    result = await window.reemail.connect(address);
  } catch (err) {
    // A fault in the app, not in the address: show it rather than wait forever.
    busy = false;
    retry.disabled = false;
    say.textContent = err.message;
    throw err;
  }
  // On success the main process has already started loading the server in this window.
  if (result.ok) return;
  busy = false;
  retry.disabled = false;
  say.textContent = MESSAGES[result.reason];
}

function changeServer() {
  window.reemail.changeServer();
}

retry.addEventListener('click', tryAgain);
change.addEventListener('click', changeServer);
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'Enter') { e.preventDefault(); tryAgain(); }
  else if (e.key === 'c' && !busy) changeServer();
});
