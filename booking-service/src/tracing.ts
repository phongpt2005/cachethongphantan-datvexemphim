// Trace phân tán (OpenTelemetry -> Jaeger), CHỈ bật khi TRACING=on (lệnh: node deploy/cluster.mjs trace on).
// Phải được nạp TRƯỚC mọi module khác (dòng import đầu tiên của main.ts) để kịp gắn vào http, gRPC, pg, amqplib.
// Tắt (mặc định): không nạp thư viện nào, không tốn gì. Bật: mỗi yêu cầu đặt vé thành một trace đi qua
// gateway -> booking-service -> inventory-service -> PostgreSQL, ngữ cảnh truyền qua header traceparent của gRPC.
/* eslint-disable @typescript-eslint/no-var-requires */
if (process.env.TRACING === 'on') {
  const { NodeSDK } = require('@opentelemetry/sdk-node');
  const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
  const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
  const { ExpressInstrumentation } = require('@opentelemetry/instrumentation-express');
  const { NestInstrumentation } = require('@opentelemetry/instrumentation-nestjs-core');
  const { GrpcInstrumentation } = require('@opentelemetry/instrumentation-grpc');
  const { PgInstrumentation } = require('@opentelemetry/instrumentation-pg');
  const { AmqplibInstrumentation } = require('@opentelemetry/instrumentation-amqplib');
  const endpoint = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4318').replace(/\/$/, '');
  const quiet = /^\/(health|metrics|lb-health)/;
  const sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME || 'moviebook',
    traceExporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces`, timeoutMillis: 2000 }),
    instrumentations: [
      // Bỏ qua kiểm tra sức khoẻ / Prometheus (mỗi 2–5 s) để Jaeger chỉ chứa yêu cầu của khách
      new HttpInstrumentation({ ignoreIncomingRequestHook: (req: any) => quiet.test(req.url || ''), ignoreOutgoingRequestHook: (o: any) => String(o.path || '').startsWith('/v1/traces') || String(o.path || '').startsWith('/status') }),
      new ExpressInstrumentation(),
      new NestInstrumentation(),
      new GrpcInstrumentation(),
      new PgInstrumentation({ enhancedDatabaseReporting: false }), // không ghi tham số câu lệnh (email, tên khách) vào trace
      new AmqplibInstrumentation(),
    ],
  });
  sdk.start();
  const stop = () => sdk.shutdown().catch(() => {});
  process.once('SIGTERM', stop);
  console.log(`[TRACING] bật: gửi trace tới ${endpoint} (service ${process.env.OTEL_SERVICE_NAME})`);
}
export {};
