<?php

declare(strict_types=1);

namespace App\Http;

use App\Http\Attributes\Route;
use App\Support\Container;
use ReflectionClass;
use ReflectionMethod;

/**
 * 基于 PHP 8 属性的极简路由器。
 */
final class Router
{
    /** @var array<int, array{method: string, pattern: string, handler: callable}> */
    private array $routes = [];

    public function __construct(private readonly Container $container)
    {
    }

    /**
     * 扫描控制器上的 Route 属性并登记路由。
     */
    public function register(string $controllerClass): void
    {
        $reflection = new ReflectionClass($controllerClass);
        $prefix = '';
        foreach ($reflection->getAttributes(Route::class) as $attribute) {
            $prefix = $attribute->newInstance()->path;
        }

        $container = $this->container;
        foreach ($reflection->getMethods(ReflectionMethod::IS_PUBLIC) as $method) {
            foreach ($method->getAttributes(Route::class) as $attribute) {
                /** @var Route $route */
                $route = $attribute->newInstance();
                $path = rtrim($prefix, '/') . $route->path;
                $this->routes[] = [
                    'method' => strtoupper($route->method),
                    'pattern' => $path === '' ? '/' : $path,
                    'handler' => static function (Request $request, string ...$parameters) use ($controllerClass, $method, $container): Response {
                        $controller = $container->get($controllerClass);
                        $result = $controller->{$method->getName()}($request, ...$parameters);

                        return $result instanceof Response ? $result : Response::html((string) $result);
                    },
                ];
            }
        }
    }

    public function dispatch(Request $request): Response
    {
        foreach ($this->routes as $route) {
            if ($route['method'] !== $request->method()) {
                continue;
            }

            $parameters = $this->match($route['pattern'], $request->path());
            if ($parameters === null) {
                continue;
            }

            return ($route['handler'])($request, ...$parameters);
        }

        return Response::html('<h1>404 Not Found</h1>', 404);
    }

    /**
     * @return string[]|null 匹配到的路径参数
     */
    private function match(string $pattern, string $path): ?array
    {
        $regex = preg_replace_callback(
            '/\{(\w+)\}/',
            static fn (array $matches): string => '(?P<' . $matches[1] . '>[^/]+)',
            preg_quote($pattern, '#'),
        );
        if ($regex === null || preg_match('#^' . $regex . '$#', $path, $matches) !== 1) {
            return null;
        }

        $parameters = [];
        foreach ($matches as $key => $value) {
            if (is_string($key)) {
                $parameters[] = $value;
            }
        }

        return $parameters;
    }
}
