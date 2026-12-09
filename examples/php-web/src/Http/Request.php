<?php

declare(strict_types=1);

namespace App\Http;

/**
 * 请求对象：只保留演示需要的字段。
 */
final class Request
{
    /**
     * @param array<string, string> $query
     */
    public function __construct(
        private readonly string $method,
        private readonly string $path,
        private readonly array $query = [],
    ) {
    }

    public static function fromGlobals(): self
    {
        $path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
        /** @var array<string, string> $query */
        $query = $_GET;

        return new self(
            strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET'),
            rtrim($path, '/') === '' ? '/' : rtrim($path, '/'),
            $query,
        );
    }

    public function method(): string
    {
        return $this->method;
    }

    public function path(): string
    {
        return $this->path;
    }

    public function query(string $key, ?string $default = null): ?string
    {
        return $this->query[$key] ?? $default;
    }
}
