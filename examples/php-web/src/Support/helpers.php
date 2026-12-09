<?php

declare(strict_types=1);

namespace App\Support;

/**
 * 读取环境变量（没有时用默认值）。
 */
function env(string $key, ?string $default = null): ?string
{
    $value = getenv($key);

    return $value === false ? $default : $value;
}

/**
 * HTML 转义，模板里到处都在用。
 */
function e(?string $value): string
{
    return htmlspecialchars($value ?? '', ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
}

/**
 * 把金额（分）格式化成两位小数。
 */
function money(int $cents, string $currency = 'CNY'): string
{
    return $currency . ' ' . number_format($cents / 100, 2);
}
