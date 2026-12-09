<?php

declare(strict_types=1);

namespace App\Support;

use RuntimeException;

/**
 * 极简服务容器：演示项目只需要「注册 + 取」两件事。
 */
final class Container
{
    /** @var array<string, object> */
    private array $instances = [];

    public function set(string $id, object $instance): void
    {
        $this->instances[$id] = $instance;
    }

    public function get(string $id): object
    {
        if (!isset($this->instances[$id])) {
            throw new RuntimeException("service not found: {$id}");
        }

        return $this->instances[$id];
    }
}
