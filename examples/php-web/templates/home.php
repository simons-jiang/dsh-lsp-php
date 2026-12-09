<?php
/** @var string $title */
/** @var Order[] $orders */
/** @var string|null $revenue */
use App\Domain\Order;
use function App\Support\e;
use function App\Support\money;
?>
<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <title><?= e($title) ?></title>
    <style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 40px; }
        table { border-collapse: collapse; width: 100%; max-width: 720px; }
        th, td { border-bottom: 1px solid #ddd; padding: 8px 12px; text-align: left; }
        .muted { color: #888; }
    </style>
</head>
<body>
<h1><?= e($title) ?></h1>

<p>共 <strong><?= count($orders) ?></strong> 个订单，总额 <strong><?= e($revenue) ?></strong>。</p>

<table>
    <thead>
    <tr>
        <th>订单号</th>
        <th>状态</th>
        <th>明细</th>
        <th>金额</th>
    </tr>
    </thead>
    <tbody>
    <?php foreach ($orders as $order): ?>
        <tr>
            <td><a href="/orders/<?= e($order->number()) ?>"><?= e($order->displayNumber()) ?></a></td>
            <td><?= e($order->status()->label()) ?></td>
            <td><?= count($order->items()) ?></td>
            <td><?= e(money($order->total()->cents())) ?></td>
        </tr>
    <?php endforeach; ?>
    <?php if ($orders === []): ?>
        <tr><td colspan="4" class="muted">还没有订单。</td></tr>
    <?php endif; ?>
    </tbody>
</table>

<p class="muted"><a href="/orders">全部订单</a> · <a href="/orders/pending">待支付</a></p>
</body>
</html>
