require('dotenv').config();
const xrayManager = require('./xray-manager');

async function sync() {
    console.log('Starting sync with Supabase...');
    const result = await xrayManager.syncWithSupabase();

    if (result.success) {
        console.log(`Sync completed successfully. ${result.count} users synced.`);
    } else {
        console.error('Sync failed:', result.error);
    }

    process.exit(result.success ? 0 : 1);
}

sync();