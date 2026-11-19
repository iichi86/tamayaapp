export const shop = {
  name: 'むさしの玉屋',
  area: '東京都中野区・新中野駅周辺',
  address: '東京都中野区本町4-30-14' as string | null,
  phone: '03-3381-7012' as string | null,
  hours: '10:00〜19:00（基本定休日：月曜日）' as string | null,
  informationSource: '店舗関係者からの提供情報（2026年10月31日）',
  colors: {
    // Warm sakura paper, with a deeper azuki accent for readable controls.
    // Keep the existing token names so the visual update cannot alter shop rules.
    cream: '#FFF6F8', white: '#FFFDFC', ink: '#443238', green: '#873F54',
    muted: '#79636B', line: '#E8D5DC', pale: '#F9E3EA', gold: '#836637',
    sakura: '#F6C4D1', sakuraSoft: '#FBEAF0',
  },
  products: [] as { id: string; name: string; motif: string; description: string | null; price: number | null }[],
  reward: { stampsRequired: 10, discountYen: 100, validityDays: 30, dailyLimit: 1 },
} as const;
