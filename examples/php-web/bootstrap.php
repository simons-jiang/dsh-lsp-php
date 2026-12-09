<?php

declare(strict_types=1);

/**
 * 最小自动加载器：演示项目不依赖 `composer install` 也能跑。
 *
 * 真正的项目里这里会是 `require __DIR__ . '/vendor/autoload.php'`。
 */
spl_autoload_register(static function (string $class): void {
    $prefixes = [
        'App\\' => __DIR__ . '/src/',
        'Acme\\Money\\' => __DIR__ . '/vendor/acme/money/src/',
    ];

    foreach ($prefixes as $prefix => $directory) {
        if (!str_starts_with($class, $prefix)) {
            continue;
        }

        $relative = substr($class, strlen($prefix));
        $file = $directory . str_replace('\\', '/', $relative) . '.php';
        if (is_file($file)) {
            require $file;
        }

        return;
    }
});

require_once __DIR__ . '/src/Support/helpers.php';
require_once __DIR__ . '/vendor/acme/money/src/helpers.php';
