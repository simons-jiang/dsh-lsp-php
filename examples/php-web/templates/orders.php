<?php
/** @var string $title */
/** @var Order[] $orders */
/** @var string $filter */
use App\Domain\Order;
use function App\Support\e;
use function App\Support\money;
?>
<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <title><?= e($title) ?></title>
</head>
<body>
<h1><?= e($title) ?>（<?= e($filter) ?>）</h1>

<ul>
    <?php foreach ($orders as $order): ?>
        <li>
            <a href="/orders/<?= e($order->number()) ?>"><?= e($order->number()) ?></a>
            — <?= e($order->status()->label()) ?>
            — <?= e(money($order->total()->cents())) ?>
        </li>
    <?php endforeach; ?>
    <?php if ($orders === []): ?>
        <li>没有符合条件的订单。</li>
    <?php endif; ?>
</ul>

<p><a href="/">返回首页</a></p>
</body>
</html>
