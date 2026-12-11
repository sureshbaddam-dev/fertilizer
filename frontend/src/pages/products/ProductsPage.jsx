import React, { useState, lazy, Suspense } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle, Package } from 'lucide-react';
import ProductsHeaderBar from '../../components/products/ProductsHeaderBar';
import ProductsTable from '../../components/products/ProductsTable';
import ProductsRightSummary from '../../components/products/ProductsRightSummary';
import PageLayout from '../../components/ui/PageHeaderContainer';
import { productService } from '../../services/productService';
import { masterService } from '../../services/masterService';
import { authService } from '../../services/authService';
import { getAgriCategoryColor } from '../../theme/agriTheme';
import { toast } from '../../contexts/ToastContext';

const ProductDetailsDrawer = lazy(() => import('../../components/products/ProductDetailsDrawer'));
const EditProductDrawer = lazy(() => import('../../components/products/EditProductDrawer'));
const QuickAddProductDrawer = lazy(() => import('../../components/purchases/QuickAddProductDrawer'));

export default function ProductsPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const currentUser = authService.getCurrentUser();
  const currentUserId = currentUser?.id || currentUser?._id;

  // Active Category Tab Filter state
  const [activeTab, setActiveTab] = useState('All Products');
  const [searchQuery, setSearchQuery] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  // Selected Product & Side-by-Side Drawers State
  const [selectedProductId, setSelectedProductId] = useState(null);
  const [selectedViewProduct, setSelectedViewProduct] = useState(null);
  const [isEditingProduct, setIsEditingProduct] = useState(false);
  const [liveDraftValues, setLiveDraftValues] = useState(null);

  // Delete Confirmation Modal State
  const [selectedDeleteProduct, setSelectedDeleteProduct] = useState(null);
  const [deleteConfirmInput, setDeleteConfirmInput] = useState('');
  const isDeleteConfirmed = deleteConfirmInput.trim() === 'DELETE';

  // Create Product Drawer State
  const [isAddProductOpen, setIsAddProductOpen] = useState(false);

  // Fetch Masters for Brand, Category & Unit Dropdowns
  const { data: mastersData } = useQuery({
    queryKey: ['masters-all', currentUserId],
    queryFn: masterService.getAllMasters,
    enabled: !!currentUserId,
  });

  const suppliers = React.useMemo(() => mastersData?.data?.suppliers || [], [mastersData]);
  const brands = React.useMemo(() => mastersData?.data?.brands || [], [mastersData]);
  const categories = React.useMemo(() => mastersData?.data?.categories || [], [mastersData]);
  const units = React.useMemo(() => mastersData?.data?.units || [], [mastersData]);

  // Fetch Products List API (Fetch all products for client-side filtering & dashboard statistics)
  const { data: productsApiData } = useQuery({
    queryKey: ['products', currentUserId, { scope: 'catalog' }],
    queryFn: () => productService.getProducts(),
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    enabled: !!currentUserId,
  });

  // Fetch Single Product Details API when selectedProductId changes
  const { data: singleProductRes } = useQuery({
    queryKey: ['product-details', currentUserId, selectedProductId],
    queryFn: async () => {
      if (!selectedProductId) return null;
      const res = await productService.getProductById(selectedProductId);
      return res.data?.product || res.data;
    },
    enabled: Boolean(selectedProductId && currentUserId),
    staleTime: 5 * 60 * 1000,
  });

  const activeViewProduct = singleProductRes || selectedViewProduct;

  const displayProductsList = React.useMemo(
    () => productsApiData?.data?.products || [],
    [productsApiData]
  );

  // Dynamic Metrics & Category Counts
  const totalProducts = displayProductsList.length;
  const activeCount = displayProductsList.filter((p) => p.isActive !== false).length;
  const lowStockCount = displayProductsList.filter((p) => {
    const stock = p.totalStock ?? p.currentStock ?? 0;
    const alert = p.minimumStockAlert ?? p.lowStockAlert ?? 10;
    return stock <= alert && stock > alert / 2;
  }).length;
  const outOfStockCount = displayProductsList.filter((p) => (p.totalStock ?? p.currentStock ?? 0) <= 0).length;

  const dynamicCategoryCounts = React.useMemo(() => {
    const counts = { all: totalProducts, 'All Products': totalProducts };
    displayProductsList.forEach((p) => {
      const catName = (p.categoryId?.name || p.category || '').trim();
      if (catName) {
        counts[catName] = (counts[catName] || 0) + 1;
      }
    });
    return counts;
  }, [displayProductsList, totalProducts]);

  // Completely Dynamic Category Distribution from Database Products
  const categoryDistribution = React.useMemo(() => {
    if (!displayProductsList || displayProductsList.length === 0) return [];

    const totalCount = displayProductsList.length;
    const catMap = {};

    displayProductsList.forEach((p) => {
      const rawCat = p.categoryId?.name || p.category || 'Others';
      const catName = rawCat.trim() || 'Others';
      if (!catMap[catName]) {
        catMap[catName] = 0;
      }
      catMap[catName] += 1;
    });

    const list = Object.keys(catMap).map((catName) => {
      const count = catMap[catName];
      const numericPct = totalCount > 0 ? Math.round((count / totalCount) * 100) : 0;
      const color = getAgriCategoryColor(catName);
      return {
        name: catName,
        label: catName,
        count,
        percentage: `${numericPct}%`,
        numericPct,
        color,
      };
    });

    return list.sort((a, b) => b.count - a.count);
  }, [displayProductsList]);

  const dynamicLowStockItems = displayProductsList
    .filter((p) => {
      const stock = p.totalStock ?? p.currentStock ?? 0;
      const alert = p.minimumStockAlert ?? p.lowStockAlert ?? 10;
      return stock <= alert;
    })
    .map((p) => {
      const stock = p.totalStock ?? p.currentStock ?? 0;
      const alert = p.minimumStockAlert ?? p.lowStockAlert ?? 10;
      const unit = p.defaultUnitId?.shortName || p.unit || 'Bag';
      return {
        name: p.name,
        image: p.image || p.imageUrl || p.productPicUrl || p.images?.[0],
        alertBelow: `${alert} ${unit}`,
        qty: `${stock} ${unit}`,
        color: stock === 0 ? 'text-red-600 font-bold' : 'text-amber-600 font-medium',
      };
    });

  const filteredProducts = React.useMemo(() => {
    return displayProductsList.filter((p) => {
      const pCategory = p.categoryId?.name || p.category || '';
      const pName = p.name || '';
      const pBrand = p.brandId?.name || p.brand || '';

      const matchesTab = activeTab === 'All Products' || pCategory.toLowerCase().includes(activeTab.toLowerCase());
      const matchesSearch =
        !searchQuery.trim() ||
        pName.toLowerCase().includes(searchQuery.toLowerCase()) ||
        pBrand.toLowerCase().includes(searchQuery.toLowerCase()) ||
        pCategory.toLowerCase().includes(searchQuery.toLowerCase());

      return matchesTab && matchesSearch;
    });
  }, [displayProductsList, activeTab, searchQuery]);

  // Clamp pagination safely without an effect
  const totalPages = Math.max(1, Math.ceil(filteredProducts.length / pageSize));
  const safeCurrentPage = currentPage > totalPages ? 1 : currentPage;

  // Slice filtered products for current page display
  const paginatedProducts = React.useMemo(() => {
    const startIndex = (safeCurrentPage - 1) * pageSize;
    return filteredProducts.slice(startIndex, startIndex + pageSize);
  }, [filteredProducts, safeCurrentPage, pageSize]);

  // Handlers resetting page to 1 on filter, search, and page size changes
  const handleTabChange = (tab) => {
    setActiveTab(tab);
    setCurrentPage(1);
  };

  const handleSearchChange = (query) => {
    setSearchQuery(query);
    setCurrentPage(1);
  };

  const handlePageSizeChange = (newSize) => {
    setPageSize(newSize);
    setCurrentPage(1);
  };

  // Live Draft Merger for Real-Time Preview
  const displayProduct = React.useMemo(() => {
    if (!activeViewProduct) return null;
    if (!liveDraftValues) return activeViewProduct;

    const brandObj = brands.find((b) => b._id === liveDraftValues.brandId) || activeViewProduct.brandId;
    const categoryObj = categories.find((c) => c._id === liveDraftValues.categoryId) || activeViewProduct.categoryId;
    const unitObj = units.find((u) => u._id === liveDraftValues.unitId) || activeViewProduct.defaultUnitId;

    return {
      ...activeViewProduct,
      name: liveDraftValues.name !== undefined ? liveDraftValues.name : activeViewProduct.name,
      brandId: brandObj,
      categoryId: categoryObj,
      category: categoryObj?.name || activeViewProduct.category,
      defaultUnitId: unitObj,
      unit: unitObj?.shortName || unitObj?.name || activeViewProduct.unit,
      defaultPurchaseRate: liveDraftValues.purchasePrice !== undefined ? liveDraftValues.purchasePrice : activeViewProduct.defaultPurchaseRate,
      purchasePrice: liveDraftValues.purchasePrice !== undefined ? liveDraftValues.purchasePrice : activeViewProduct.purchasePrice,
      defaultSellingPrice: liveDraftValues.sellingPrice !== undefined ? liveDraftValues.sellingPrice : activeViewProduct.defaultSellingPrice,
      sellingPrice: liveDraftValues.sellingPrice !== undefined ? liveDraftValues.sellingPrice : activeViewProduct.sellingPrice,
      defaultMrp: liveDraftValues.mrp !== undefined ? liveDraftValues.mrp : activeViewProduct.defaultMrp,
      mrp: liveDraftValues.mrp !== undefined ? liveDraftValues.mrp : activeViewProduct.mrp,
      hsnCode: liveDraftValues.hsnCode !== undefined ? liveDraftValues.hsnCode : activeViewProduct.hsnCode,
      gstRate: liveDraftValues.gstRate !== undefined ? liveDraftValues.gstRate : activeViewProduct.gstRate,
      minimumStockAlert: liveDraftValues.lowStockAlert !== undefined ? liveDraftValues.lowStockAlert : activeViewProduct.minimumStockAlert,
      lowStockAlert: liveDraftValues.lowStockAlert !== undefined ? liveDraftValues.lowStockAlert : activeViewProduct.lowStockAlert,
      description: liveDraftValues.description !== undefined ? liveDraftValues.description : activeViewProduct.description,
      image: liveDraftValues.image || activeViewProduct.image,
    };
  }, [activeViewProduct, liveDraftValues, brands, categories, units]);

  // Update Mutation
  const updateMutation = useMutation({
    mutationFn: (data) => productService.updateProduct(data),
    onSuccess: (res) => {
      const updated = res.data?.product || res.data || displayProduct;
      queryClient.invalidateQueries({ queryKey: ['products'] });
      queryClient.invalidateQueries({ queryKey: ['product-details'] });
      queryClient.invalidateQueries({ queryKey: ['product-detail-drawer'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-products'] });
      queryClient.invalidateQueries({ queryKey: ['drawer-top-selling-products'] });
      queryClient.invalidateQueries({ queryKey: ['top-selling-products'] });
      setSelectedViewProduct(updated);
      setIsEditingProduct(false);
      setLiveDraftValues(null);
      toast.success('Product updated successfully');
    },
    onError: (err) => {
      toast.error('Failed to update product', { description: err?.response?.data?.message || err?.message });
    },
  });

  // Soft Delete Mutation
  const deleteMutation = useMutation({
    mutationFn: (id) => productService.deactivateProduct(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['products'] });
      setSelectedDeleteProduct(null);
      setSelectedViewProduct(null);
      setSelectedProductId(null);
      setIsEditingProduct(false);
      setLiveDraftValues(null);
      setDeleteConfirmInput('');
      toast.success('Product deleted successfully');
    },
    onError: (err) => {
      toast.error('Failed to delete product', { description: err?.response?.data?.message || err?.message });
    },
  });

  const handleConfirmDelete = () => {
    if (selectedDeleteProduct && isDeleteConfirmed && !deleteMutation.isPending) {
      deleteMutation.mutate(selectedDeleteProduct._id || selectedDeleteProduct.id);
    }
  };

  const handleSelectProductRow = (p) => {
    const pId = p._id || p.id;
    setSelectedProductId(pId);
    setSelectedViewProduct(p);
    setIsEditingProduct(false);
    setLiveDraftValues(null);
  };

  const handleOpenEditProduct = (p) => {
    const pId = p._id || p.id;
    setSelectedProductId(pId);
    setSelectedViewProduct(p);
    setIsEditingProduct(true);
    setLiveDraftValues(null);
  };

  return (
    <>
      <PageLayout
        title="Products"
        breadcrumb="Vedixa ERP > Products"
        icon={Package}
      >
        <ProductsHeaderBar
          activeTab={activeTab}
          onTabChange={handleTabChange}
          categories={categories}
          filterCounts={dynamicCategoryCounts}
          searchQuery={searchQuery}
          onSearchChange={handleSearchChange}
          onOpenFilterModal={() => { }}
        />

        <div className="flex flex-col items-start gap-3.5 lg:flex-row">
          <div className="w-full min-w-0 flex-1">
            <ProductsTable
              products={paginatedProducts}
              totalCount={filteredProducts.length}
              currentPage={safeCurrentPage}
              pageSize={pageSize}
              onPageChange={setCurrentPage}
              onPageSizeChange={handlePageSizeChange}
              onViewProduct={handleSelectProductRow}
              onEditProduct={handleOpenEditProduct}
            />
          </div>

          <div className="w-full shrink-0 lg:w-64 xl:w-68">
            <ProductsRightSummary
              summaryStats={{
                totalProducts,
                activeProducts: activeCount,
                lowStockProducts: lowStockCount,
                outOfStockProducts: outOfStockCount,
              }}
              categoryDistribution={categoryDistribution}
              lowStockItems={dynamicLowStockItems}
              onOpenAddProduct={() => setIsAddProductOpen(true)}
              onNavigateStockEntry={() => navigate('/purchases/new')}
              onNavigateLowStockReport={() => { }}
              onNavigateCategories={() => navigate('/settings/masters/categories')}
            />
          </div>
        </div>
      </PageLayout>

      {/* Dynamic Master-Detail Side-by-Side Overlay */}
      {Boolean(activeViewProduct) && (
        <div className="fixed inset-0 z-50 overflow-y-auto bg-black/40 backdrop-blur-xs flex items-center justify-center p-4 transition-all duration-300">
          <div className={`flex flex-col xl:flex-row items-center xl:items-start justify-center gap-4 w-full transition-all duration-300 ${isEditingProduct ? 'max-w-6xl' : 'max-w-[480px]'
            }`}>

            {/* 1. Left Panel: Product Details Drawer (View Mode & Live Preview) */}
            <div className={`w-full max-w-[480px] bg-white rounded-2xl shadow-2xl border border-gray-100 flex flex-col justify-between overflow-hidden transition-all duration-300 ${isEditingProduct ? 'shrink-0' : 'mx-auto'
              }`}>
              <Suspense fallback={null}>
                <ProductDetailsDrawer
                  isOpen={true}
                  product={displayProduct}
                  isEmbedded={true}
                  onClose={() => {
                    setSelectedViewProduct(null);
                    setSelectedProductId(null);
                    setIsEditingProduct(false);
                    setLiveDraftValues(null);
                  }}
                  onEditProduct={(fullProd) => {
                    if (fullProd) setSelectedViewProduct(fullProd);
                    setIsEditingProduct(true);
                    setLiveDraftValues(null);
                  }}
                  onDeleteProduct={(p) => setSelectedDeleteProduct(p)}
                />
              </Suspense>
            </div>

            {/* 2. Right Panel: Edit Product Form (Opens Side-by-Side when isEditingProduct === true) */}
            {isEditingProduct && (
              <div className="w-full max-w-[620px] bg-white rounded-2xl shadow-2xl border border-gray-100 flex flex-col justify-between overflow-hidden animate-in slide-in-from-right duration-300">
                <Suspense fallback={null}>
                  <EditProductDrawer
                    isOpen={true}
                    product={activeViewProduct}
                    suppliers={suppliers}
                    brands={brands}
                    categories={categories}
                    units={units}
                    isEmbedded={true}
                    isSaving={updateMutation.isPending}
                    onClose={() => {
                      setIsEditingProduct(false);
                      setLiveDraftValues(null);
                    }}
                    onDraftChange={(draft) => setLiveDraftValues(draft)}
                    onSave={(data) => updateMutation.mutate(data)}
                  />
                </Suspense>
              </div>
            )}

          </div>
        </div>
      )}

      {/* Create Product Drawer */}
      {isAddProductOpen && (
        <Suspense fallback={null}>
          <QuickAddProductDrawer
            isOpen={isAddProductOpen}
            onClose={() => setIsAddProductOpen(false)}
            onSuccess={() => {
              queryClient.invalidateQueries({ queryKey: ['products'] });
              setIsAddProductOpen(false);
            }}
          />
        </Suspense>
      )}

      {/* Soft Delete Safety Confirmation Modal */}
      {selectedDeleteProduct && (
        <div className="fixed inset-0 z-50 overflow-y-auto bg-black/40 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl space-y-4 animate-in zoom-in-95 duration-150 border border-gray-100">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-full bg-red-50 text-red-600 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div className="space-y-1">
                <h3 className="text-base font-bold text-gray-900">Delete Product?</h3>
                <p className="text-xs text-gray-500 leading-relaxed">
                  Are you sure you want to delete <strong className="text-gray-900">{selectedDeleteProduct.name}</strong>? This action will remove it from active screens while preserving all historical data and invoice references.
                </p>
              </div>
            </div>

            <div className="space-y-1.5 pt-1">
              <label className="text-[11px] font-semibold text-gray-700 block">
                To confirm deletion, type <span className="font-mono font-bold text-red-600 bg-red-50 px-1.5 py-0.5 rounded border border-red-200">DELETE</span> below:
              </label>
              <input
                type="text"
                value={deleteConfirmInput}
                onChange={(e) => setDeleteConfirmInput(e.target.value)}
                placeholder="Type DELETE"
                className="w-full h-9 px-3 text-xs font-mono font-bold border border-gray-300 rounded-lg focus:outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500 bg-white"
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && isDeleteConfirmed && !deleteMutation.isPending) {
                    handleConfirmDelete();
                  }
                }}
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-gray-100">
              <button
                type="button"
                onClick={() => {
                  setSelectedDeleteProduct(null);
                  setDeleteConfirmInput('');
                }}
                className="px-4 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg text-xs font-medium transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                disabled={!isDeleteConfirmed || deleteMutation.isPending}
                className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-lg text-xs font-medium shadow-2xs transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {deleteMutation.isPending ? 'Deleting...' : 'Delete Product'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
