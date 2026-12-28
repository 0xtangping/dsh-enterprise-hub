FROM alpine:3.20

LABEL maintainer="dsh-enterprise-hub" \
      description="Hardened base image for DSH multi-tenant isolation runtime"

# Pre-install standard CLI utilities, runtimes, and CA certificates
RUN apk update && \
    apk add --no-cache \
        bash \
        procps \
        ripgrep \
        grep \
        file \
        python3 \
        nodejs \
        npm \
        git \
        ffmpeg \
        tzdata \
        wget \
        curl \
        ca-certificates && \
    cp /usr/share/zoneinfo/UTC /etc/localtime && \
    echo "UTC" > /etc/timezone && \
    rm -rf /var/cache/apk/*

CMD ["sleep", "infinity"]
