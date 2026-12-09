<?php

declare(strict_types=1);

namespace App\Support;

/**
 * 字符串工具：静态工具类的导航样例。
 */
final class Str
{
    public static function slug(string $value): string
    {
        $value = strtolower(trim($value));

        return preg_replace('/[^a-z0-9]+/', '-', $value) ?? '';
    }

    public static function title(string $value): string
    {
        return ucwords(str_replace(['-', '_'], ' ', $value));
    }

    public static function mask(string $value, int $visible = 4): string
    {
        $length = strlen($value);
        if ($length <= $visible) {
            return $value;
        }

        return str_repeat('*', $length - $visible) . substr($value, -$visible);
    }
}
