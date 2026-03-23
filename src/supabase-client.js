const { createClient } = require('@supabase/supabase-js');
require('dotenv').config();

class SupabaseClient {
    constructor() {
        this.supabase = createClient(
            process.env.SUPABASE_URL,
            process.env.SUPABASE_SERVICE_ROLE_KEY // Используем service_role ключ для админ-доступа
        );
    }

    // Получение пользователя по ID
    async getUser(userId) {
        const { data, error } = await this.supabase
            .from('users')
            .select(`
                *,
                subscriptions!inner (
                    id,
                    status,
                    end_date,
                    tariff_id,
                    auto_renew,
                    tariffs (
                        id,
                        name,
                        price,
                        devices_limit,
                        speed_limit,
                        data_count
                    )
                )
            `)
            .eq('id', userId)
            .single();

        if (error) throw error;
        return data;
    }

    // Получение пользователя по email
    async getUserByEmail(email) {
        const { data, error } = await this.supabase
            .from('users')
            .select('*')
            .eq('email', email)
            .single();

        if (error && error.code !== 'PGRST116') throw error;
        return data;
    }

    // Получение всех активных пользователей с действующей подпиской
    async getActiveUsers() {
        const now = new Date().toISOString();

        const { data, error } = await this.supabase
            .from('users')
            .select(`
                *,
                subscriptions!inner (
                    id,
                    status,
                    end_date,
                    tariff_id,
                    tariffs (
                        id,
                        name,
                        price,
                        devices_limit,
                        speed_limit,
                        data_count
                    )
                )
            `)
            .eq('subscriptions.status', 'active')
            .gte('subscriptions.end_date', now)
            .eq('vpn_config_generated', true)
            .not('vpn_uuid', 'is', null);

        if (error) throw error;
        return data;
    }

    // Получение пользователей с истекшей подпиской
    async getExpiredUsers() {
        const now = new Date().toISOString();

        const { data, error } = await this.supabase
            .from('users')
            .select(`
                *,
                subscriptions!inner (
                    id,
                    status,
                    end_date
                )
            `)
            .eq('subscriptions.status', 'active')
            .lt('subscriptions.end_date', now)
            .eq('vpn_config_generated', true);

        if (error) throw error;
        return data;
    }

    // Получение активной подписки пользователя
    async getActiveSubscription(userId) {
        const now = new Date().toISOString();

        const { data, error } = await this.supabase
            .from('subscriptions')
            .select(`
                *,
                tariffs (
                    id,
                    name,
                    price,
                    devices_limit,
                    speed_limit,
                    data_count
                )
            `)
            .eq('user_id', userId)
            .eq('status', 'active')
            .gte('end_date', now)
            .order('created_at', { ascending: false })
            .limit(1)
            .single();

        if (error && error.code !== 'PGRST116') throw error;
        return data;
    }

    // Создание VPN конфигурации
    async createVpnConfig(userId, vpnUuid, serverId, configLink) {
        const { data, error } = await this.supabase
            .from('vpn_configs')
            .insert({
                user_id: userId,
                vpn_uuid: vpnUuid,
                server_id: serverId,
                config_link: configLink,
                status: 'active'
            })
            .select()
            .single();

        if (error) throw error;

        // Обновляем пользователя
        await this.supabase
            .from('users')
            .update({
                vpn_uuid: vpnUuid,
                vpn_config_link: configLink,
                vpn_config_generated: true
            })
            .eq('id', userId);

        return data;
    }

    // Деактивация VPN конфигурации
    async deactivateVpnConfig(userId) {
        // Обновляем vpn_configs
        const { error: configError } = await this.supabase
            .from('vpn_configs')
            .update({
                status: 'expired',
                updated_at: new Date()
            })
            .eq('user_id', userId)
            .eq('status', 'active');

        if (configError) throw configError;

        // Обновляем пользователя
        const { error: userError } = await this.supabase
            .from('users')
            .update({
                vpn_config_generated: false
            })
            .eq('id', userId);

        if (userError) throw userError;

        return true;
    }

    // Запись подключения
    async createConnection(userId, serverId) {
        const { data, error } = await this.supabase
            .from('connections')
            .insert({
                user_id: userId,
                server_id: serverId,
                start_time: new Date()
            })
            .select()
            .single();

        if (error) throw error;
        return data;
    }

    // Обновление подключения (завершение)
    async updateConnection(connectionId, trafficSent, trafficRecv) {
        const { error } = await this.supabase
            .from('connections')
            .update({
                traffic_sent: trafficSent,
                traffic_recv: trafficRecv,
                end_time: new Date()
            })
            .eq('id', connectionId);

        if (error) throw error;
        return true;
    }

    // Получение последнего активного подключения
    async getActiveConnection(userId) {
        const { data, error } = await this.supabase
            .from('connections')
            .select('*')
            .eq('user_id', userId)
            .is('end_time', null)
            .order('start_time', { ascending: false })
            .limit(1)
            .single();

        if (error && error.code !== 'PGRST116') throw error;
        return data;
    }

    // Получение всех активных VPN конфигураций
    async getActiveVpnConfigs() {
        const { data, error } = await this.supabase
            .from('vpn_configs')
            .select(`
                *,
                users (
                    id,
                    email,
                    login
                ),
                servers (
                    id,
                    country,
                    city,
                    ip_address
                )
            `)
            .eq('status', 'active');

        if (error) throw error;
        return data;
    }

    // Получение сервера с наименьшей нагрузкой
    async getLeastLoadedServer() {
        const { data, error } = await this.supabase
            .from('servers')
            .select('*')
            .eq('is_active', true)
            .order('load', { ascending: true })
            .limit(1)
            .single();

        if (error && error.code !== 'PGRST116') throw error;
        return data;
    }

    // Обновление нагрузки сервера
    async updateServerLoad(serverId, load) {
        const { error } = await this.supabase
            .from('servers')
            .update({ load: load })
            .eq('id', serverId);

        if (error) throw error;
        return true;
    }

    // Получение статистики трафика пользователя
    async getUserTrafficStats(userId, days = 30) {
        const startDate = new Date();
        startDate.setDate(startDate.getDate() - days);

        const { data, error } = await this.supabase
            .from('connections')
            .select('traffic_sent, traffic_recv, start_time')
            .eq('user_id', userId)
            .gte('start_time', startDate.toISOString());

        if (error) throw error;

        const totalSent = data.reduce((sum, c) => sum + (c.traffic_sent || 0), 0);
        const totalRecv = data.reduce((sum, c) => sum + (c.traffic_recv || 0), 0);

        return {
            total_sent: totalSent,
            total_recv: totalRecv,
            total: totalSent + totalRecv,
            connections_count: data.length
        };
    }

    // Деактивация пользователя (полная)
    async deactivateUser(userId) {
        // Деактивируем VPN конфигурацию
        await this.deactivateVpnConfig(userId);

        // Обновляем статус подписки
        const { error } = await this.supabase
            .from('subscriptions')
            .update({ status: 'expired' })
            .eq('user_id', userId)
            .eq('status', 'active');

        if (error) throw error;

        return true;
    }

    // Аудит действий
    async auditLog(userId, action, details = null, ipAddress = null) {
        const { error } = await this.supabase
            .from('audit_logs')
            .insert({
                user_id: userId,
                action: action,
                details: details,
                ip_address: ipAddress
            });

        if (error) console.error('Audit log error:', error);
    }
}

module.exports = new SupabaseClient();