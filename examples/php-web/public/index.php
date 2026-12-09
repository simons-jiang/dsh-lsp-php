<?php

declare(strict_types=1);

use App\Controller\HomeController;
use App\Controller\OrderController;
use App\Http\Request;
use App\Http\Router;
use App\Repository\InMemoryOrderRepository;
use App\Repository\OrderRepositoryInterface;
use App\Service\OrderService;
use App\Support\Container;

require dirname(__DIR__) . '/bootstrap.php';

$container = new Container();
$container->set(InMemoryOrderRepository::class, InMemoryOrderRepository::demo());
/** @var OrderRepositoryInterface $repository */
$repository = $container->get(InMemoryOrderRepository::class);
$container->set(OrderService::class, new OrderService($repository));
$container->set(HomeController::class, new HomeController($container->get(OrderService::class)));
$container->set(OrderController::class, new OrderController($container->get(OrderService::class)));

$router = new Router($container);
$router->register(HomeController::class);
$router->register(OrderController::class);

$response = $router->dispatch(Request::fromGlobals());
$response->send();
