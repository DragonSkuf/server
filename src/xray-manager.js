const fs = require('fs').promises;
const { v4: uuidv4 } = require('uuid');
const { createClient } = require('@supabase/supabase-js');

class XrayManager {
    constructor() {
        this.supabase = createClient(
            process.env.SUPABASE_URL,
            process.env.SUPABASE_SERVICE_ROLE_KEY
        );
        this.configPath = process.env.XRAY_CONFIG_PATH;
    }

    async syncWithSupabase() {
        try {
            const now = new Date().toISOString();

            // Получаем активные подписки
            const { data: activeSubs } = await this.supabase
                .from('subscriptions')
                .select(`
                    user_id,
                    users!inner (
                        id,
                        email,
                        vpn_uuid,
                        vpn_config_generated
                    )
                `)
                .eq('status', 'active')
                .gte('end_date', now);

            // Синхронизируем с Xray
            const config = await this.readConfig();
            const inbound = config.inbounds.find(i => i.protocol === 'vless');

            if (inbound) {
                inbound.settings.clients = activeSubs
                    .filter(sub => sub.users?.vpn_uuid && sub.users.vpn_config_generated)
                    .map(sub => ({
                        id: sub.users.vpn_uuid,
                        email: sub.users.email,
                        flow: "xtls-rprx-vision"
                    }));

                await this.writeConfig(config);
                await this.restartXray();
            }

            return { success: true, count: inbound?.settings.clients.length || 0 };

        } catch (error) {
            console.error('Sync error:', error);
            return { success: false, error: error.message };
        }
    }

    async readConfig() {
        const data = await fs.readFile(this.configPath, 'utf8');
        return JSON.parse(data);
    }

    async writeConfig(config) {
        await fs.writeFile(this.configPath, JSON.stringify(config, null, 2));
    }

    async restartXray() {
        const { exec } = require('child_process');
        const util = require('util');
        const execPromise = util.promisify(exec);
        await execPromise('systemctl restart xray');
    }
}

module.exports = new XrayManager();