<?php
/** @var string $title */
/** @var Order $order */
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
<h1><?= e($title) ?></h1>

<p>状态：<strong><?= e($order->status()->label()) ?></strong></p>

<table>
    <thead>
    <tr><th>SKU</th><th>数量</th><th>单价</th><th>小计</th></tr>
    </thead>
    <tbody>
    <?php foreach ($order->items() as $item): ?>
        <tr>
            <td><?= e($item->sku()) ?></td>
            <td><?= $item->quantity() ?></td>
            <td><?= e(money($item->price()->cents())) ?></td>
            <td><?= e(money($item->subtotal()->cents())) ?></td>
        </tr>
    <?php endforeach; ?>
    </tbody>
</table>

<p>合计：<strong><?= e(money($order->total()->cents())) ?></strong></p>

<?php if ($order->status()->cancellable()): ?>
    <form method="post" action="/orders/<?= e($order->number()) ?>/cancel">
        <button type="submit">取消订单</button>
    </form>
<?php endif; ?>

<p><a href="/orders">返回列表</a></p>
</body>
</html>
