const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs').promises;
const cron = require('node-cron');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3001;

// Supabase клиент
const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY // Используем service_role для админ-доступа
);

// Middleware
app.use(cors());
app.use(express.json());

// Middleware для проверки API ключа (для запросов от сайта)
const authMiddleware = (req, res, next) => {
    const apiKey = req.headers['x-api-key'];
    if (apiKey !== process.env.API_SECRET_KEY) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
};

// ============= КОНФИГУРАЦИЯ XRAY =============
const XRAY_CONFIG_PATH = process.env.XRAY_CONFIG_PATH || '/usr/local/etc/xray/config.json';
const SERVER_ADDRESS = process.env.SERVER_ADDRESS;
const VLESS_PORT = process.env.VLESS_PORT || 443;
const WS_PATH = process.env.WS_PATH || '/';

// Чтение конфигурации Xray
async function readXrayConfig() {
    try {
        const data = await fs.readFile(XRAY_CONFIG_PATH, 'utf8');
        return JSON.parse(data);
    } catch (error) {
        console.error('Error reading Xray config:', error);
        return getDefaultXrayConfig();
    }
}

// Запись конфигурации Xray
async function writeXrayConfig(config) {
    await fs.writeFile(XRAY_CONFIG_PATH, JSON.stringify(config, null, 2));
}

// Конфигурация по умолчанию
function getDefaultXrayConfig() {
    return {
        "log": { "loglevel": "warning" },
        "inbounds": [{
            "port": VLESS_PORT,
            "protocol": "vless",
            "settings": {
                "clients": [],
                "decryption": "none"
            },
            "streamSettings": {
                "network": "ws",
                "security": "tls",
                "tlsSettings": {
                    "certificates": [{
                        "certificateFile": process.env.TLS_CERT_PATH,
                        "keyFile": process.env.TLS_KEY_PATH
                    }]
                },
                "wsSettings": { "path": WS_PATH }
            }
        }],
        "outbounds": [{ "protocol": "freedom", "settings": {} }]
    };
}

// Генерация VLESS ссылки
function generateVlessLink(uuid, email, serverId = null) {
    const vlessConfig = {
        v: "2",
        ps: email,
        add: SERVER_ADDRESS,
        port: VLESS_PORT,
        id: uuid,
        aid: "0",
        scy: "auto",
        net: "ws",
        type: "none",
        host: SERVER_ADDRESS,
        path: WS_PATH,
        tls: "tls"
    };

    const queryString = Object.entries(vlessConfig)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('&');

    return `vless://${uuid}@${SERVER_ADDRESS}:${VLESS_PORT}?${queryString}#${encodeURIComponent(email)}`;
}

// Добавление пользователя в Xray
async function addUserToXray(uuid, email) {
    const config = await readXrayConfig();
    const inbound = config.inbounds.find(i => i.protocol === 'vless');

    if (!inbound) {
        throw new Error('VLESS inbound not found');
    }

    inbound.settings.clients.push({
        id: uuid,
        email: email,
        flow: "xtls-rprx-vision"
    });

    await writeXrayConfig(config);

    // Перезагрузка Xray
    const { exec } = require('child_process');
    const util = require('util');
    const execPromise = util.promisify(exec);
    await execPromise('systemctl restart xray');

    return true;
}

// Удаление пользователя из Xray
async function removeUserFromXray(uuid) {
    const config = await readXrayConfig();
    const inbound = config.inbounds.find(i => i.protocol === 'vless');

    if (inbound) {
        inbound.settings.clients = inbound.settings.clients.filter(c => c.id !== uuid);
        await writeXrayConfig(config);

        const { exec } = require('child_process');
        const util = require('util');
        const execPromise = util.promisify(exec);
        await execPromise('systemctl restart xray');
    }

    return true;
}

// ============= API ENDPOINTS =============

// 1. Создание VPN конфигурации для пользователя (вызывается с сайта)
app.post('/api/vpn/generate', authMiddleware, async (req, res) => {
    try {
        const { userId, email, tariffId, subscriptionEnd } = req.body;

        // Проверяем, есть ли уже конфигурация
        const { data: existingConfig } = await supabase
            .from('vpn_configs')
            .select('*')
            .eq('user_id', userId)
            .eq('status', 'active')
            .single();

        if (existingConfig) {
            return res.json({
                success: true,
                config_link: existingConfig.config_link,
                uuid: existingConfig.vpn_uuid,
                already_exists: true
            });
        }

        // Получаем информацию о тарифе и сервере
        const { data: tariff } = await supabase
            .from('tariffs')
            .select('*')
            .eq('id', tariffId)
            .single();

        // Выбираем сервер с наименьшей нагрузкой
        const { data: server } = await supabase
            .from('servers')
            .select('*')
            .eq('is_active', true)
            .order('load', { ascending: true })
            .limit(1)
            .single();

        // Генерируем UUID
        const vpnUuid = uuidv4();

        // Генерируем ссылку
        const configLink = generateVlessLink(vpnUuid, email);

        // Добавляем пользователя в Xray
        await addUserToXray(vpnUuid, email);

        // Сохраняем в базу данных
        const { data: vpnConfig, error } = await supabase
            .from('vpn_configs')
            .insert({
                user_id: userId,
                vpn_uuid: vpnUuid,
                server_id: server?.id,
                config_link: configLink,
                status: 'active'
            })
            .select()
            .single();

        if (error) throw error;

        // Обновляем пользователя
        await supabase
            .from('users')
            .update({
                vpn_uuid: vpnUuid,
                vpn_config_link: configLink,
                vpn_config_generated: true
            })
            .eq('id', userId);

        // Записываем подключение
        await supabase
            .from('connections')
            .insert({
                user_id: userId,
                server_id: server?.id,
                start_time: new Date()
            });

        res.json({
            success: true,
            config_link: configLink,
            uuid: vpnUuid,
            server: server
        });

    } catch (error) {
        console.error('Error generating VPN config:', error);
        res.status(500).json({ error: error.message });
    }
});

// 2. Удаление VPN конфигурации (при окончании подписки)
app.post('/api/vpn/revoke', authMiddleware, async (req, res) => {
    try {
        const { userId, uuid } = req.body;

        // Удаляем из Xray
        if (uuid) {
            await removeUserFromXray(uuid);
        }

        // Обновляем статус в БД
        await supabase
            .from('vpn_configs')
            .update({ status: 'expired', updated_at: new Date() })
            .eq('user_id', userId)
            .eq('status', 'active');

        // Обновляем пользователя
        await supabase
            .from('users')
            .update({
                vpn_config_generated: false
            })
            .eq('id', userId);

        // Обновляем последнее подключение
        await supabase
            .from('connections')
            .update({ end_time: new Date() })
            .eq('user_id', userId)
            .is('end_time', null);

        res.json({ success: true });

    } catch (error) {
        console.error('Error revoking VPN config:', error);
        res.status(500).json({ error: error.message });
    }
});

// 3. Обновление трафика (от Xray)
app.post('/api/vpn/traffic', authMiddleware, async (req, res) => {
    try {
        const { uuid, traffic_sent, traffic_recv, session_duration } = req.body;

        // Находим пользователя по UUID
        const { data: vpnConfig } = await supabase
            .from('vpn_configs')
            .select('user_id')
            .eq('vpn_uuid', uuid)
            .eq('status', 'active')
            .single();

        if (!vpnConfig) {
            return res.status(404).json({ error: 'Config not found' });
        }

        // Обновляем трафик в последнем подключении
        const { data: connection } = await supabase
            .from('connections')
            .select('id')
            .eq('user_id', vpnConfig.user_id)
            .is('end_time', null)
            .order('start_time', { ascending: false })
            .limit(1)
            .single();

        if (connection) {
            await supabase
                .from('connections')
                .update({
                    traffic_sent: traffic_sent,
                    traffic_recv: traffic_recv,
                    end_time: new Date()
                })
                .eq('id', connection.id);
        }

        res.json({ success: true });

    } catch (error) {
        console.error('Error updating traffic:', error);
        res.status(500).json({ error: error.message });
    }
});

// 4. Получение активных пользователей для синхронизации
app.get('/api/vpn/active-users', authMiddleware, async (req, res) => {
    try {
        const now = new Date().toISOString();

        const { data: activeSubscriptions } = await supabase
            .from('subscriptions')
            .select(`
                id,
                user_id,
                end_date,
                status,
                users!inner (
                    id,
                    email,
                    login,
                    vpn_uuid
                ),
                tariffs (
                    name,
                    devices_limit,
                    speed_limit,
                    data_count
                )
            `)
            .eq('status', 'active')
            .gte('end_date', now);

        res.json({
            success: true,
            users: activeSubscriptions
        });

    } catch (error) {
        console.error('Error getting active users:', error);
        res.status(500).json({ error: error.message });
    }
});

// 5. Синхронизация конфигурации (полная перезапись Xray config)
app.post('/api/vpn/sync', authMiddleware, async (req, res) => {
    try {
        const now = new Date().toISOString();

        // Получаем всех активных пользователей с действующей подпиской
        const { data: activeUsers } = await supabase
            .from('subscriptions')
            .select(`
                user_id,
                end_date,
                users!inner (
                    id,
                    email,
                    login,
                    vpn_uuid
                )
            `)
            .eq('status', 'active')
            .gte('end_date', now);

        // Собираем конфигурацию
        const config = getDefaultXrayConfig();
        const clients = [];

        for (const sub of activeUsers) {
            if (sub.users?.vpn_uuid) {
                clients.push({
                    id: sub.users.vpn_uuid,
                    email: sub.users.email,
                    flow: "xtls-rprx-vision"
                });
            }
        }

        config.inbounds[0].settings.clients = clients;

        // Сохраняем конфигурацию
        await writeXrayConfig(config);

        // Перезагружаем Xray
        const { exec } = require('child_process');
        const util = require('util');
        const execPromise = util.promisify(exec);
        await execPromise('systemctl restart xray');

        res.json({
            success: true,
            users_count: clients.length
        });

    } catch (error) {
        console.error('Error syncing config:', error);
        res.status(500).json({ error: error.message });
    }
});

// 6. Health check
app.get('/health', (req, res) => {
    res.json({ status: 'OK', timestamp: new Date() });
});

// ============= ПЛАНИРОВЩИК ЗАДАЧ =============

// Проверка и удаление истекших подписок (каждый час)
cron.schedule('0 * * * *', async () => {
    console.log('Checking expired subscriptions...');

    try {
        const now = new Date().toISOString();

        // Находим истекшие подписки
        const { data: expiredSubs } = await supabase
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
            .lt('end_date', now);

        for (const sub of expiredSubs) {
            if (sub.users?.vpn_uuid && sub.users.vpn_config_generated) {
                console.log(`Removing user ${sub.users.email} from Xray`);

                // Удаляем из Xray
                await removeUserFromXray(sub.users.vpn_uuid);

                // Обновляем статус в БД
                await supabase
                    .from('vpn_configs')
                    .update({ status: 'expired', updated_at: new Date() })
                    .eq('user_id', sub.user_id)
                    .eq('status', 'active');

                await supabase
                    .from('users')
                    .update({ vpn_config_generated: false })
                    .eq('id', sub.user_id);
            }
        }

        console.log(`Processed ${expiredSubs.length} expired users`);

    } catch (error) {
        console.error('Error checking expired subscriptions:', error);
    }
});

// Запуск сервера
app.listen(PORT, () => {
    console.log(`VPN API Server running on port ${PORT}`);
    console.log(`Xray config path: ${XRAY_CONFIG_PATH}`);
});

module.exports = app;