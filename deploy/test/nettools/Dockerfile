# Công cụ gây lỗi mạng cho chaos.mjs: chạy chung không gian mạng với container đích (--net container:<tên>)
# để `tc netem` làm chậm / làm rơi gói tin của riêng container đó, không đụng gì tới image của dịch vụ.
FROM alpine:3.20
RUN apk add --no-cache iproute2-tc
