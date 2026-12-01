// What the update strip and the too-old page say about the updater (updater.js), shared by both.

function megabytes(bytes) {
  return (bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0);
}

// The sentence for a status, or '' when there is nothing to say.
function updateNote(status) {
  switch (status.phase) {
    case 'available':
      return 'A new version of reemail is ready.';
    case 'downloading':
      return status.total
        ? `Downloading the update, ${megabytes(status.bytes)} of ${megabytes(status.total)} MB.`
        : 'Downloading the update.';
    case 'installing':
      return 'Installing the update. reemail will open again by itself.';
    case 'failed':
      return `The update did not finish: ${status.error}`;
    default:
      return '';
  }
}

// Whether the update button belongs on screen, and what it says.
function updateButton(status) {
  if (status.phase === 'available' || status.phase === 'current') return 'update';
  if (status.phase === 'failed') return 'try again';
  return null;
}
