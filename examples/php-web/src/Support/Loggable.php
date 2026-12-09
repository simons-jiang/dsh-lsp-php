<?php

declare(strict_types=1);

namespace App\Support;

/**
 * 给服务类用的日志能力。
 */
trait Loggable
{
    /**
     * @param array<string, mixed> $context
     */
    public function log(string $message, array $context = []): void
    {
        $line = '[' . static::class . '] ' . $message;
        if ($context !== []) {
            $line .= ' ' . json_encode($context, JSON_UNESCAPED_UNICODE);
        }

        error_log($line);
    }
}
