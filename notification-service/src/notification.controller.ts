import { Controller } from '@nestjs/common';
import { EventPattern, Payload, Ctx, RmqContext } from '@nestjs/microservices';
import * as os from 'os';

// Outbox gửi "ít nhất một lần" -> có thể nhận trùng một sự kiện; nhớ các bookingId gần nhất để không gửi email 2 lần
const SEEN_LIMIT = 10_000;

@Controller()
export class NotificationController {
  private readonly hostname = os.hostname();
  private readonly seen = new Set<string>();

  @EventPattern('booking.confirmed')
  async handleBookingConfirmed(@Payload() data: any, @Ctx() context: RmqContext) {
    const receivedTime = new Date().toISOString();
    const channel = context.getChannelRef();
    const originalMsg = context.getMessage();

    if (data?.bookingId && this.seen.has(data.bookingId)) {
      console.log(`[NOTIFICATION-SERVICE] [HOST: ${this.hostname}] Bỏ qua sự kiện trùng booking=${data.bookingId}`);
      try { channel.ack(originalMsg); } catch (e) {}
      return;
    }

    console.log(`\n================================================================================`);
    console.log(`[NOTIFICATION-SERVICE] [HOST: ${this.hostname}] [TIME: ${receivedTime}]`);
    console.log(`📩 [ASYNC EVENT RECEIVED] Event: "booking.confirmed" from RabbitMQ`);
    console.log(`--------------------------------------------------------------------------------`);
    console.log(`🎟️  SIMULATING EMAIL DISPATCH:`);
    console.log(`   • To Customer     : ${data.userName}${data.email ? ` <${data.email}>` : ''}`);
    console.log(`   • Booking ID      : ${data.bookingId}`);
    console.log(`   • Movie           : ${data.movieName}`);
    console.log(`   • Showtime ID     : ${data.showtimeId}`);
    console.log(`   • Seat Code       : ${data.seatCode} (ID: ${data.seatId})`);
    console.log(`   • Status          : ${data.status}`);
    console.log(`   • Booking Created : ${data.createdAt}`);
    console.log(`   • Source Node     : ${data.processedByHost}`);
    console.log(`   • Notification At : ${receivedTime}`);
    console.log(`✅ Email successfully queued & sent to ${data.userName} for Seat ${data.seatCode}!`);
    console.log(`================================================================================\n`);

    if (data?.bookingId) {
      this.seen.add(data.bookingId);
      if (this.seen.size > SEEN_LIMIT) this.seen.delete(this.seen.values().next().value);
    }

    // Acknowledge message
    try {
      channel.ack(originalMsg);
    } catch (e) {
      // Channel may already auto-ack if noAck: true
    }
  }
}
