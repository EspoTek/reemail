// The strip under the server's pages while an update is on offer or under way (main.js shows and hides it).
const note = document.getElementById('note');
const go = document.getElementById('go');
const goLabel = document.getElementById('go-label');
const later = document.getElementById('later');

function show(status) {
  note.textContent = updateNote(status);
  const label = updateButton(status);
  go.hidden = label === null;
  if (label) goLabel.textContent = label;
  later.hidden = !(status.phase === 'available' || status.phase === 'failed');
}

go.addEventListener('click', () => window.reemail.update());
later.addEventListener('click', () => window.reemail.updateLater());
window.reemail.onUpdate(show);
window.reemail.updateStatus().then(show);
