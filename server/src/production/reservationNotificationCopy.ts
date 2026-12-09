import type { ReservationStatus } from '../../../shared/commerce.js';

interface NotificationCopy { title: string; body: string }

/** Only fixed wording: private reservation details never leave the app in a push. */
export function reservationNotificationCopy(status: ReservationStatus, audience: 'staff' | 'member'): NotificationCopy {
  if (audience === 'staff') {
    if (status === 'requested') return {
      title: '新しい取り置きのお申し込み',
      body: '新しい取り置き依頼が届きました。内容を確認して、受付可否をご回答ください。',
    };
    if (status === 'expired') return {
      title: '未承認の取り置きが期限切れになりました',
      body: '受取希望日時を過ぎた未承認の依頼があります。取り置きの一覧をご確認ください。',
    };
  } else {
    if (status === 'approved') return {
      title: 'お取り置きできます',
      body: 'お店が取り置きを承認しました。受取日時をアプリで確認のうえご来店ください。お支払いは店頭でお願いします。',
    };
    if (status === 'rejected') return {
      title: '今回はお取り置きできません',
      body: '申し訳ありません。今回のお取り置きはお受けできません。別の商品や日時については、お店へご相談ください。',
    };
    if (status === 'collected') return {
      title: 'お受け取りが完了しました',
      body: '取り置き商品の受け渡しが完了しました。ご利用ありがとうございました。',
    };
    if (status === 'expired') return {
      title: 'お取り置きの受付が終了しました',
      body: 'お店の承認前に受取希望日時を過ぎたため、今回の依頼は確定していません。ご不明な場合はお店へご連絡ください。',
    };
  }
  return { title: 'お取り置きに更新があります', body: 'お取り置きの最新状況をアプリでご確認ください。' };
}

export function reservationChatNotificationCopy(fromStaff: boolean): NotificationCopy {
  return {
    title: fromStaff ? 'お店からメッセージが届きました' : 'お客様からメッセージが届きました',
    body: 'お取り置きについての新着メッセージがあります。アプリのチャットをご確認ください。',
  };
}
