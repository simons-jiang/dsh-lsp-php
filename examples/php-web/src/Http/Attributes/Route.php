<?php

declare(strict_types=1);

namespace App\Http\Attributes;

use Attribute;

/**
 * 路由声明：类上写前缀，方法上写具体路径。
 */
#[Attribute(Attribute::TARGET_CLASS | Attribute::TARGET_METHOD)]
final class Route
{
    public function __construct(
        public readonly string $path = '/',
        public readonly string $method = 'GET',
    ) {
    }
}
