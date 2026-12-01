// Shown instead of the server when it cannot be reached, or when it and this app were built for different contract
// levels (see CLAUDE.md): then it says which one needs updating, and an app that is too old offers its update here.

const MESSAGES = {
  unreachable: 'Could not reach that address. Check the address and your network connection, then try again.',
  not_reemail: 'That address answered, but it is not a reemail server. Check the address and try again.',
  server_old: 'This reemail server is older than this app. Update the server, then try again.',
  app_old: 'This reemail server needs a newer version of this app.',
};

const params = new URLSearchParams(location.search);
const address = params.get('address');
const reason = params.get('reason');
const say = document.getElementById('say');
const tip = document.getElementById('tip');
const retry = document.getElementById('retry');
const update = document.getElementById('update');
const updateLabel = document.getElementById('update-label');
const change = document.getElementById('change');

document.getElementById('where').textContent = address;
say.textContent = MESSAGES[reason];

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

// ── an app too old for its server: the update takes the place of trying again ──

let asked = false; // the update button has been pressed on this page

function showUpdate(status) {
  if (status.phase === 'off') {
    tip.textContent = 'Install the newest version of reemail, then open it again.';
  } else if (status.phase === 'current' && asked) {
    tip.textContent = 'There is no newer version of this app yet. Try again later.';
  } else {
    tip.textContent = updateNote(status);
  }
  tip.hidden = !tip.textContent;
  const label = updateButton(status);
  update.hidden = label === null;
  if (label) updateLabel.textContent = label;
}

function startUpdate() {
  if (update.hidden) return;
  asked = true;
  window.reemail.update();
}

if (reason === 'app_old') {
  retry.hidden = true;
  window.reemail.onUpdate(showUpdate);
  window.reemail.updateStatus().then((status) => {
    showUpdate(status);
    // Without an updater (a development build, or the .deb) trying again is all there is.
    if (status.phase === 'off') retry.hidden = false;
  });
}

update.addEventListener('click', startUpdate);
retry.addEventListener('click', tryAgain);
change.addEventListener('click', changeServer);
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    if (!update.hidden) startUpdate();
    else if (!retry.hidden) tryAgain();
  } else if (e.key === 'c' && !busy) changeServer();
});
