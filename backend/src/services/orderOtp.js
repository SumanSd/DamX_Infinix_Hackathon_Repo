import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt } from 'node:crypto';

const secret = () => process.env.OTP_ENCRYPTION_KEY || process.env.JWT_SECRET || 'dev-secret-change-this';
const encryptionKey = () => createHash('sha256').update('canteen-order-otp-encryption\0').update(secret()).digest();
const otpDigest = otp => createHmac('sha256', secret()).update(`canteen-order-otp\0${otp}`).digest('hex');

export function encryptCollectionOtp(otp) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(otp, 'utf8'), cipher.final()]);
  return [iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ciphertext.toString('base64url')].join('.');
}

export function decryptCollectionOtp(value) {
  if (!value) return null;
  const [ivText, tagText, ciphertextText] = value.split('.');
  if (!ivText || !tagText || !ciphertextText) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(ivText, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(ciphertextText, 'base64url')), decipher.final()]).toString('utf8');
  } catch { return null; }
}

export function hashCollectionOtp(otp) {
  return otpDigest(otp);
}

export async function createCollectionOtpFields(Order, reservedHashes = new Set()) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const otp = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const hash = otpDigest(otp);
    if (reservedHashes.has(hash) || await Order.exists({ collectionOtpHash: hash })) continue;
    reservedHashes.add(hash);
    return { collectionOtp: otp, collectionOtpEncrypted: encryptCollectionOtp(otp), collectionOtpHash: hash, otpFailedAttempts: 0, otpLockedUntil: null };
  }
  throw new Error('Could not allocate a unique collection OTP. Please try again.');
}

export function studentOrderResponse(order) {
  const value = order?.toObject ? order.toObject() : { ...order };
  const otp = decryptCollectionOtp(value.collectionOtpEncrypted);
  delete value.collectionOtpEncrypted;
  delete value.collectionOtpHash;
  delete value.otpFailedAttempts;
  delete value.otpLockedUntil;
  if (otp && ['placed', 'packing', 'ready_takeaway', 'ready_dining'].includes(value.status) && value.orderSource !== 'OFFLINE') value.collectionOtp = otp;
  else delete value.collectionOtp;
  return value;
}

export async function backfillActiveOrderOtps(Order) {
  const activeStatuses = ['placed', 'packing', 'ready_takeaway', 'ready_dining'];
  const missingOtpOrders = await Order.find({
    studentId: { $exists: true, $ne: null },
    orderSource: { $ne: 'OFFLINE' },
    status: { $in: activeStatuses },
    $or: [{ collectionOtpHash: { $exists: false } }, { collectionOtpEncrypted: { $exists: false } }]
  }).select('+collectionOtpHash +collectionOtpEncrypted').lean();
  for (const order of missingOtpOrders) {
    const fields = await createCollectionOtpFields(Order);
    await Order.updateOne({
      _id: order._id,
      status: { $in: activeStatuses },
      $or: [{ collectionOtpHash: { $exists: false } }, { collectionOtpEncrypted: { $exists: false } }]
    }, { $set: {
      collectionOtpEncrypted: fields.collectionOtpEncrypted,
      collectionOtpHash: fields.collectionOtpHash,
      otpFailedAttempts: 0,
      otpLockedUntil: null
    } });
  }
}
