# demo-php-web

`dsh-lsp-php` 的端到端测试项目：一个不依赖数据库的极简 PHP Web 应用。

- 原生 PHP 8.2+，零运行时依赖；
- 类/接口/Trait/枚举、命名空间与 `use` 别名、构造器提升、属性（Attribute）、
  docblock 泛型（`@return Order[]`）、静态泛化调用、混合 HTML 模板都有覆盖；
- `vendor/` 里有一个假的 Composer 包 `acme/money`，用来验证「索引跳过 vendor、
  按 Composer autoload 按需解析外部类型」的行为。

## 运行

```bash
php -S 127.0.0.1:8000 public/index.php
```

然后打开 <http://127.0.0.1:8000/>。

不需要 `composer install`：`bootstrap.php` 里有一个最小自动加载器。

## 在 dsh-ide-window 里测试

1. 在 DSH 里打开这个目录作为工作区；
2. 打开 `src/Service/OrderService.php`，双击 `$this->repository->all()` 的 `all()`，
   应跳到 `OrderRepositoryInterface::all()`；
3. 在 `OrderController::show()` 里双击 `find()`：应跳到 `OrderService::find()`；
4. 在 `OrderRepositoryInterface::all()` 上按实现手势：应列出 `InMemoryOrderRepository::all()`；
5. 打开 `templates/home.php`，`$order->total()` 应能跳到 `Order::total()`；
6. 打开 `src/Domain/OrderItem.php`，`Money` 应跳到 `vendor/acme/money/src/Money.php`。
