'use strict';

// Kept for one release so that an update runner installed before this change still finds the script it calls after
// the build (the cloud runner is a root-installed copy of cloud/update.sh). The edits this script used to make now
// come from lib/session-reader.ts and apply-core-patch.mjs. Delete it once every installed runner has been reinstalled.
console.log('native-runtime-patch: nothing to do; the app source and the core patch carry these edits now');
