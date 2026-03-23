const cron = require('node-cron');
const supabaseClient = require('./supabase-client');
const xrayManager = require('./xray-manager');

class Scheduler {
    constructor() {
        this.checkInterval = '0 */6 * * *'; // Каждые 6 часов (вместо ежедневного)
    }

    start() {
        console.log('📅 Планировщик задач запущен');
        console.log('   - Проверка истекших подписок: каждые 6 часов');
        console.log('   - Синхронизация с Xray: ежечасно');

        // Запускаем проверку подписок
        cron.schedule(this.checkInterval, async () => {
            await this.checkExpiredSubscriptions();
        });

        // Запускаем синхронизацию Xray
        cron.schedule('0 * * * *', async () => {
            await this.syncXrayConfig();
        });

        // Запускаем немедленную проверку при старте
        setTimeout(async () => {
            await this.checkExpiredSubscriptions();
            await this.syncXrayConfig();
        }, 5000);
    }

    async checkExpiredSubscriptions() {
        try {
            console.log('🔍 Проверка истекших подписок...', new Date().toISOString());

            // Получаем пользователей с истекшей подпиской
            const expiredUsers = await supabaseClient.getExpiredUsers();

            if (expiredUsers.length === 0) {
                console.log('✅ Нет пользователей с истекшей подпиской');
                return;
            }

            console.log(`⚠️ Найдено пользователей с истекшей подпиской: ${expiredUsers.length}`);

            // Обрабатываем каждого пользователя
            for (const user of expiredUsers) {
                try {
                    console.log(`🔄 Обработка пользователя: ${user.email || user.id}`);

                    // Удаляем из конфига Xray
                    if (user.vpn_uuid) {
                        await xrayManager.removeUser(user.id, user.vpn_uuid);
                        console.log(`   ✅ Пользователь ${user.email} удален из конфига Xray`);
                    }

                    // Деактивируем в БД
                    await supabaseClient.deactivateUser(user.id);
                    console.log(`   ✅ Пользователь ${user.email} деактивирован в БД`);

                    // Логируем действие
                    await supabaseClient.auditLog(
                        user.id,
                        'subscription_expired',
                        { expired_date: new Date() }
                    );

                } catch (error) {
                    console.error(`❌ Ошибка обработки пользователя ${user.email}:`, error.message);
                }
            }

            // Перезагружаем Xray для применения изменений
            if (expiredUsers.length > 0) {
                await xrayManager.restartXray();
                console.log('🔄 Xray перезагружен');
            }

        } catch (error) {
            console.error('❌ Ошибка при проверке подписок:', error);
        }
    }

    async syncXrayConfig() {
        try {
            console.log('🔄 Синхронизация Xray с базой данных...', new Date().toISOString());

            // Получаем активные конфигурации из БД
            const activeConfigs = await supabaseClient.getActiveVpnConfigs();

            // Получаем активных пользователей из подписок
            const activeUsers = await supabaseClient.getActiveUsers();

            console.log(`   - Активных VPN конфигураций в БД: ${activeConfigs.length}`);
            console.log(`   - Активных подписок: ${activeUsers.length}`);

            // Синхронизируем Xray
            const result = await xrayManager.syncWithSupabase(activeUsers);

            if (result.success) {
                console.log(`✅ Синхронизация завершена. Активных пользователей в Xray: ${result.count}`);
            } else {
                console.error('❌ Ошибка синхронизации:', result.error);
            }

        } catch (error) {
            console.error('❌ Ошибка при синхронизации Xray:', error);
        }
    }

    // Метод для ручной проверки
    async manualCheck() {
        console.log('🔄 Ручная проверка...');
        await this.checkExpiredSubscriptions();
    }

    // Метод для ручной синхронизации
    async manualSync() {
        console.log('🔄 Ручная синхронизация...');
        await this.syncXrayConfig();
    }
}

module.exports = new Scheduler();