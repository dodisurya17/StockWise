export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export type Database = {
  public: {
    Tables: {
      audit_logs: {
        Row: {
          action: string;
          actor_id: string | null;
          created_at: string;
          details: NonNullable<Json>;
          entity_id: string | null;
          entity_type: string;
          id: string;
        };
        ComputedFields: never;
        Insert: {
          action: string;
          actor_id?: string | null;
          created_at?: string;
          details?: NonNullable<Json>;
          entity_id?: string | null;
          entity_type: string;
          id?: string;
        };
        Update: {
          action?: string;
          actor_id?: string | null;
          created_at?: string;
          details?: NonNullable<Json>;
          entity_id?: string | null;
          entity_type?: string;
          id?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'audit_logs_actor_id_fkey';
            columns: ['actor_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
        ];
      };
      backup_history: {
        Row: {
          action_type: string;
          backup_version: string;
          checksum_sha256: string | null;
          completed_at: string | null;
          created_at: string;
          created_by: string;
          error_message: string | null;
          expires_at: string | null;
          file_format: string;
          file_size_bytes: number | null;
          filename: string;
          id: string;
          record_counts: NonNullable<Json>;
          schema_version: string;
          status: string;
          storage_path: string | null;
        };
        ComputedFields: never;
        Insert: {
          action_type: string;
          backup_version: string;
          checksum_sha256?: string | null;
          completed_at?: string | null;
          created_at?: string;
          created_by: string;
          error_message?: string | null;
          expires_at?: string | null;
          file_format?: string;
          file_size_bytes?: number | null;
          filename: string;
          id?: string;
          record_counts?: NonNullable<Json>;
          schema_version: string;
          status?: string;
          storage_path?: string | null;
        };
        Update: {
          action_type?: string;
          backup_version?: string;
          checksum_sha256?: string | null;
          completed_at?: string | null;
          created_at?: string;
          created_by?: string;
          error_message?: string | null;
          expires_at?: string | null;
          file_format?: string;
          file_size_bytes?: number | null;
          filename?: string;
          id?: string;
          record_counts?: NonNullable<Json>;
          schema_version?: string;
          status?: string;
          storage_path?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'backup_history_created_by_fkey';
            columns: ['created_by'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
        ];
      };
      batch_inventory_balances: {
        Row: {
          batch_id: string;
          location_id: string;
          product_id: string;
          quantity_on_hand: number;
          updated_at: string;
          version: number;
        };
        ComputedFields: never;
        Insert: {
          batch_id: string;
          location_id: string;
          product_id: string;
          quantity_on_hand?: number;
          updated_at?: string;
          version?: number;
        };
        Update: {
          batch_id?: string;
          location_id?: string;
          product_id?: string;
          quantity_on_hand?: number;
          updated_at?: string;
          version?: number;
        };
        Relationships: [
          {
            foreignKeyName: 'batch_inventory_balances_batch_id_fkey';
            columns: ['batch_id'];
            isOneToOne: false;
            referencedRelation: 'stock_batches';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'batch_inventory_balances_location_id_fkey';
            columns: ['location_id'];
            isOneToOne: false;
            referencedRelation: 'locations';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'batch_inventory_balances_product_id_fkey';
            columns: ['product_id'];
            isOneToOne: false;
            referencedRelation: 'products';
            referencedColumns: ['id'];
          },
        ];
      };
      business_settings: {
        Row: {
          address: string | null;
          business_name: string;
          business_type: string | null;
          created_at: string;
          currency_code: string;
          default_unit_id: string | null;
          email: string | null;
          expiry_warning_days: number[];
          id: number;
          logo_path: string | null;
          onboarding_completed: boolean;
          onboarding_completed_at: string | null;
          onboarding_step: number;
          phone: string | null;
          timezone: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          address?: string | null;
          business_name?: string;
          business_type?: string | null;
          created_at?: string;
          currency_code?: string;
          default_unit_id?: string | null;
          email?: string | null;
          expiry_warning_days?: number[];
          id?: number;
          logo_path?: string | null;
          onboarding_completed?: boolean;
          onboarding_completed_at?: string | null;
          onboarding_step?: number;
          phone?: string | null;
          timezone?: string;
          updated_at?: string;
        };
        Update: {
          address?: string | null;
          business_name?: string;
          business_type?: string | null;
          created_at?: string;
          currency_code?: string;
          default_unit_id?: string | null;
          email?: string | null;
          expiry_warning_days?: number[];
          id?: number;
          logo_path?: string | null;
          onboarding_completed?: boolean;
          onboarding_completed_at?: string | null;
          onboarding_step?: number;
          phone?: string | null;
          timezone?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'business_settings_default_unit_id_fkey';
            columns: ['default_unit_id'];
            isOneToOne: false;
            referencedRelation: 'units';
            referencedColumns: ['id'];
          },
        ];
      };
      categories: {
        Row: {
          created_at: string;
          description: string | null;
          id: string;
          is_active: boolean;
          name: string;
          parent_id: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          description?: string | null;
          id?: string;
          is_active?: boolean;
          name: string;
          parent_id?: string | null;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          description?: string | null;
          id?: string;
          is_active?: boolean;
          name?: string;
          parent_id?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'categories_parent_id_fkey';
            columns: ['parent_id'];
            isOneToOne: false;
            referencedRelation: 'categories';
            referencedColumns: ['id'];
          },
        ];
      };
      feature_flags: {
        Row: {
          config: NonNullable<Json>;
          enabled: boolean;
          feature_key: string;
          updated_at: string;
          updated_by: string | null;
        };
        ComputedFields: never;
        Insert: {
          config?: NonNullable<Json>;
          enabled?: boolean;
          feature_key: string;
          updated_at?: string;
          updated_by?: string | null;
        };
        Update: {
          config?: NonNullable<Json>;
          enabled?: boolean;
          feature_key?: string;
          updated_at?: string;
          updated_by?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'feature_flags_updated_by_fkey';
            columns: ['updated_by'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
        ];
      };
      import_jobs: {
        Row: {
          completed_at: string | null;
          created_at: string;
          created_by: string;
          duplicate_policy: string;
          error_summary: NonNullable<Json>;
          expires_at: string;
          failed_rows: number;
          file_format: string;
          file_sha256: string | null;
          file_size_bytes: number | null;
          id: string;
          idempotency_key: string;
          import_type: string;
          invalid_rows: number;
          last_error_code: string | null;
          last_error_details: NonNullable<Json>;
          original_filename: string;
          processed_rows: number;
          processing_heartbeat_at: string | null;
          processing_lease_expires_at: string | null;
          processing_lease_token: string | null;
          request_hash: string | null;
          skipped_rows: number;
          source_verified_at: string | null;
          started_at: string | null;
          status: string;
          storage_cleaned_at: string | null;
          storage_path: string;
          succeeded_rows: number;
          total_rows: number;
          updated_at: string;
          valid_rows: number;
          validated_at: string | null;
        };
        ComputedFields: never;
        Insert: {
          completed_at?: string | null;
          created_at?: string;
          created_by: string;
          duplicate_policy?: string;
          error_summary?: NonNullable<Json>;
          expires_at?: string;
          failed_rows?: number;
          file_format: string;
          file_sha256?: string | null;
          file_size_bytes?: number | null;
          id?: string;
          idempotency_key: string;
          import_type: string;
          invalid_rows?: number;
          last_error_code?: string | null;
          last_error_details?: NonNullable<Json>;
          original_filename: string;
          processed_rows?: number;
          processing_heartbeat_at?: string | null;
          processing_lease_expires_at?: string | null;
          processing_lease_token?: string | null;
          request_hash?: string | null;
          skipped_rows?: number;
          source_verified_at?: string | null;
          started_at?: string | null;
          status?: string;
          storage_cleaned_at?: string | null;
          storage_path: string;
          succeeded_rows?: number;
          total_rows?: number;
          updated_at?: string;
          valid_rows?: number;
          validated_at?: string | null;
        };
        Update: {
          completed_at?: string | null;
          created_at?: string;
          created_by?: string;
          duplicate_policy?: string;
          error_summary?: NonNullable<Json>;
          expires_at?: string;
          failed_rows?: number;
          file_format?: string;
          file_sha256?: string | null;
          file_size_bytes?: number | null;
          id?: string;
          idempotency_key?: string;
          import_type?: string;
          invalid_rows?: number;
          last_error_code?: string | null;
          last_error_details?: NonNullable<Json>;
          original_filename?: string;
          processed_rows?: number;
          processing_heartbeat_at?: string | null;
          processing_lease_expires_at?: string | null;
          processing_lease_token?: string | null;
          request_hash?: string | null;
          skipped_rows?: number;
          source_verified_at?: string | null;
          started_at?: string | null;
          status?: string;
          storage_cleaned_at?: string | null;
          storage_path?: string;
          succeeded_rows?: number;
          total_rows?: number;
          updated_at?: string;
          valid_rows?: number;
          validated_at?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'import_jobs_created_by_fkey';
            columns: ['created_by'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
        ];
      };
      inventory_balances: {
        Row: {
          average_unit_cost: number;
          location_id: string;
          product_id: string;
          quantity_on_hand: number;
          total_value: number;
          updated_at: string;
          version: number;
        };
        ComputedFields: never;
        Insert: {
          average_unit_cost?: number;
          location_id: string;
          product_id: string;
          quantity_on_hand?: number;
          total_value?: number;
          updated_at?: string;
          version?: number;
        };
        Update: {
          average_unit_cost?: number;
          location_id?: string;
          product_id?: string;
          quantity_on_hand?: number;
          total_value?: number;
          updated_at?: string;
          version?: number;
        };
        Relationships: [
          {
            foreignKeyName: 'inventory_balances_location_id_fkey';
            columns: ['location_id'];
            isOneToOne: false;
            referencedRelation: 'locations';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'inventory_balances_product_id_fkey';
            columns: ['product_id'];
            isOneToOne: false;
            referencedRelation: 'products';
            referencedColumns: ['id'];
          },
        ];
      };
      inventory_transaction_item_allocations: {
        Row: {
          allocated_quantity: number;
          batch_id: string | null;
          created_at: string;
          id: string;
          transaction_item_id: string;
        };
        ComputedFields: never;
        Insert: {
          allocated_quantity: number;
          batch_id?: string | null;
          created_at?: string;
          id?: string;
          transaction_item_id: string;
        };
        Update: {
          allocated_quantity?: number;
          batch_id?: string | null;
          created_at?: string;
          id?: string;
          transaction_item_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'inventory_transaction_item_allocations_batch_id_fkey';
            columns: ['batch_id'];
            isOneToOne: false;
            referencedRelation: 'stock_batches';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'inventory_transaction_item_allocations_transaction_item_id_fkey';
            columns: ['transaction_item_id'];
            isOneToOne: false;
            referencedRelation: 'inventory_transaction_items';
            referencedColumns: ['id'];
          },
        ];
      };
      inventory_transaction_items: {
        Row: {
          base_quantity: number;
          conversion_factor_snapshot: number;
          created_at: string;
          entered_quantity: number;
          entered_unit_id: string;
          id: string;
          location_id: string;
          movement_direction: number;
          notes: string | null;
          product_id: string;
          transaction_id: string;
          unit_cost: number;
        };
        ComputedFields: never;
        Insert: {
          base_quantity: number;
          conversion_factor_snapshot: number;
          created_at?: string;
          entered_quantity: number;
          entered_unit_id: string;
          id?: string;
          location_id: string;
          movement_direction: number;
          notes?: string | null;
          product_id: string;
          transaction_id: string;
          unit_cost?: number;
        };
        Update: {
          base_quantity?: number;
          conversion_factor_snapshot?: number;
          created_at?: string;
          entered_quantity?: number;
          entered_unit_id?: string;
          id?: string;
          location_id?: string;
          movement_direction?: number;
          notes?: string | null;
          product_id?: string;
          transaction_id?: string;
          unit_cost?: number;
        };
        Relationships: [
          {
            foreignKeyName: 'inventory_transaction_items_entered_unit_id_fkey';
            columns: ['entered_unit_id'];
            isOneToOne: false;
            referencedRelation: 'units';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'inventory_transaction_items_location_id_fkey';
            columns: ['location_id'];
            isOneToOne: false;
            referencedRelation: 'locations';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'inventory_transaction_items_product_id_fkey';
            columns: ['product_id'];
            isOneToOne: false;
            referencedRelation: 'products';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'inventory_transaction_items_transaction_id_fkey';
            columns: ['transaction_id'];
            isOneToOne: false;
            referencedRelation: 'inventory_transactions';
            referencedColumns: ['id'];
          },
        ];
      };
      inventory_transactions: {
        Row: {
          created_at: string;
          created_by: string;
          id: string;
          idempotency_key: string;
          notes: string | null;
          posted_at: string;
          posted_by: string;
          reason_code: string | null;
          reference_number: string | null;
          request_hash: string;
          reversal_of_transaction_id: string | null;
          supplier_id: string | null;
          transaction_number: string;
          transaction_type: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          created_by: string;
          id?: string;
          idempotency_key: string;
          notes?: string | null;
          posted_at?: string;
          posted_by: string;
          reason_code?: string | null;
          reference_number?: string | null;
          request_hash: string;
          reversal_of_transaction_id?: string | null;
          supplier_id?: string | null;
          transaction_number: string;
          transaction_type: string;
        };
        Update: {
          created_at?: string;
          created_by?: string;
          id?: string;
          idempotency_key?: string;
          notes?: string | null;
          posted_at?: string;
          posted_by?: string;
          reason_code?: string | null;
          reference_number?: string | null;
          request_hash?: string;
          reversal_of_transaction_id?: string | null;
          supplier_id?: string | null;
          transaction_number?: string;
          transaction_type?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'inventory_transactions_created_by_fkey';
            columns: ['created_by'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
          {
            foreignKeyName: 'inventory_transactions_posted_by_fkey';
            columns: ['posted_by'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
          {
            foreignKeyName: 'inventory_transactions_reversal_of_transaction_id_fkey';
            columns: ['reversal_of_transaction_id'];
            isOneToOne: true;
            referencedRelation: 'inventory_transactions';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'inventory_transactions_supplier_id_fkey';
            columns: ['supplier_id'];
            isOneToOne: false;
            referencedRelation: 'suppliers';
            referencedColumns: ['id'];
          },
        ];
      };
      locations: {
        Row: {
          address: string | null;
          code: string;
          created_at: string;
          id: string;
          is_active: boolean;
          is_default: boolean;
          name: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          address?: string | null;
          code: string;
          created_at?: string;
          id?: string;
          is_active?: boolean;
          is_default?: boolean;
          name: string;
          updated_at?: string;
        };
        Update: {
          address?: string | null;
          code?: string;
          created_at?: string;
          id?: string;
          is_active?: boolean;
          is_default?: boolean;
          name?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      product_barcodes: {
        Row: {
          barcode: string;
          canonical_key: string;
          created_at: string;
          id: string;
          is_primary: boolean;
          product_id: string;
          symbology: string;
        };
        ComputedFields: never;
        Insert: {
          barcode: string;
          canonical_key?: string;
          created_at?: string;
          id?: string;
          is_primary?: boolean;
          product_id: string;
          symbology?: string;
        };
        Update: {
          barcode?: string;
          canonical_key?: string;
          created_at?: string;
          id?: string;
          is_primary?: boolean;
          product_id?: string;
          symbology?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'product_barcodes_product_id_fkey';
            columns: ['product_id'];
            isOneToOne: false;
            referencedRelation: 'products';
            referencedColumns: ['id'];
          },
        ];
      };
      product_unit_conversions: {
        Row: {
          conversion_factor: number;
          created_at: string;
          from_unit_id: string;
          id: string;
          product_id: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          conversion_factor: number;
          created_at?: string;
          from_unit_id: string;
          id?: string;
          product_id: string;
          updated_at?: string;
        };
        Update: {
          conversion_factor?: number;
          created_at?: string;
          from_unit_id?: string;
          id?: string;
          product_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'product_unit_conversions_from_unit_id_fkey';
            columns: ['from_unit_id'];
            isOneToOne: false;
            referencedRelation: 'units';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'product_unit_conversions_product_id_fkey';
            columns: ['product_id'];
            isOneToOne: false;
            referencedRelation: 'products';
            referencedColumns: ['id'];
          },
        ];
      };
      products: {
        Row: {
          archived_at: string | null;
          base_unit_id: string;
          category_id: string | null;
          created_at: string;
          description: string | null;
          id: string;
          image_path: string | null;
          is_active: boolean;
          min_stock_level: number;
          name: string;
          purchase_price: number;
          selling_price: number;
          sku: string;
          tracks_expiry: boolean;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          archived_at?: string | null;
          base_unit_id: string;
          category_id?: string | null;
          created_at?: string;
          description?: string | null;
          id?: string;
          image_path?: string | null;
          is_active?: boolean;
          min_stock_level?: number;
          name: string;
          purchase_price?: number;
          selling_price?: number;
          sku: string;
          tracks_expiry?: boolean;
          updated_at?: string;
        };
        Update: {
          archived_at?: string | null;
          base_unit_id?: string;
          category_id?: string | null;
          created_at?: string;
          description?: string | null;
          id?: string;
          image_path?: string | null;
          is_active?: boolean;
          min_stock_level?: number;
          name?: string;
          purchase_price?: number;
          selling_price?: number;
          sku?: string;
          tracks_expiry?: boolean;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'products_base_unit_id_fkey';
            columns: ['base_unit_id'];
            isOneToOne: false;
            referencedRelation: 'units';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'products_category_id_fkey';
            columns: ['category_id'];
            isOneToOne: false;
            referencedRelation: 'categories';
            referencedColumns: ['id'];
          },
        ];
      };
      profiles: {
        Row: {
          created_at: string;
          full_name: string;
          preferred_language: string;
          role: string;
          updated_at: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          full_name: string;
          preferred_language?: string;
          role?: string;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          created_at?: string;
          full_name?: string;
          preferred_language?: string;
          role?: string;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [];
      };
      stock_batches: {
        Row: {
          batch_number: string;
          created_at: string;
          expiry_date: string | null;
          id: string;
          manufactured_date: string | null;
          product_id: string;
          received_at: string;
          supplier_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          batch_number: string;
          created_at?: string;
          expiry_date?: string | null;
          id?: string;
          manufactured_date?: string | null;
          product_id: string;
          received_at?: string;
          supplier_id?: string | null;
        };
        Update: {
          batch_number?: string;
          created_at?: string;
          expiry_date?: string | null;
          id?: string;
          manufactured_date?: string | null;
          product_id?: string;
          received_at?: string;
          supplier_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'stock_batches_product_id_fkey';
            columns: ['product_id'];
            isOneToOne: false;
            referencedRelation: 'products';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'stock_batches_supplier_id_fkey';
            columns: ['supplier_id'];
            isOneToOne: false;
            referencedRelation: 'suppliers';
            referencedColumns: ['id'];
          },
        ];
      };
      stock_count_items: {
        Row: {
          balance_version_snapshot: number;
          batch_id: string | null;
          counted_at: string | null;
          counted_quantity: number | null;
          created_at: string;
          id: string;
          notes: string | null;
          product_id: string;
          stock_count_id: string;
          system_quantity_snapshot: number;
          updated_at: string;
          variance_quantity: number | null;
        };
        ComputedFields: never;
        Insert: {
          balance_version_snapshot?: number;
          batch_id?: string | null;
          counted_at?: string | null;
          counted_quantity?: number | null;
          created_at?: string;
          id?: string;
          notes?: string | null;
          product_id: string;
          stock_count_id: string;
          system_quantity_snapshot: number;
          updated_at?: string;
          variance_quantity?: never;
        };
        Update: {
          balance_version_snapshot?: number;
          batch_id?: string | null;
          counted_at?: string | null;
          counted_quantity?: number | null;
          created_at?: string;
          id?: string;
          notes?: string | null;
          product_id?: string;
          stock_count_id?: string;
          system_quantity_snapshot?: number;
          updated_at?: string;
          variance_quantity?: never;
        };
        Relationships: [
          {
            foreignKeyName: 'stock_count_items_batch_id_fkey';
            columns: ['batch_id'];
            isOneToOne: false;
            referencedRelation: 'stock_batches';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'stock_count_items_product_id_fkey';
            columns: ['product_id'];
            isOneToOne: false;
            referencedRelation: 'products';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'stock_count_items_stock_count_id_fkey';
            columns: ['stock_count_id'];
            isOneToOne: false;
            referencedRelation: 'stock_counts';
            referencedColumns: ['id'];
          },
        ];
      };
      stock_counts: {
        Row: {
          completed_at: string | null;
          count_number: string;
          created_at: string;
          created_by: string;
          id: string;
          location_id: string;
          notes: string | null;
          post_idempotency_key: string | null;
          post_request_hash: string | null;
          posted_by: string | null;
          posted_transaction_id: string | null;
          started_at: string | null;
          status: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          completed_at?: string | null;
          count_number: string;
          created_at?: string;
          created_by: string;
          id?: string;
          location_id: string;
          notes?: string | null;
          post_idempotency_key?: string | null;
          post_request_hash?: string | null;
          posted_by?: string | null;
          posted_transaction_id?: string | null;
          started_at?: string | null;
          status?: string;
          updated_at?: string;
        };
        Update: {
          completed_at?: string | null;
          count_number?: string;
          created_at?: string;
          created_by?: string;
          id?: string;
          location_id?: string;
          notes?: string | null;
          post_idempotency_key?: string | null;
          post_request_hash?: string | null;
          posted_by?: string | null;
          posted_transaction_id?: string | null;
          started_at?: string | null;
          status?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'stock_counts_created_by_fkey';
            columns: ['created_by'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
          {
            foreignKeyName: 'stock_counts_location_id_fkey';
            columns: ['location_id'];
            isOneToOne: false;
            referencedRelation: 'locations';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'stock_counts_posted_by_fkey';
            columns: ['posted_by'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
          {
            foreignKeyName: 'stock_counts_posted_transaction_id_fkey';
            columns: ['posted_transaction_id'];
            isOneToOne: true;
            referencedRelation: 'inventory_transactions';
            referencedColumns: ['id'];
          },
        ];
      };
      stock_movements: {
        Row: {
          allocation_id: string;
          batch_id: string | null;
          created_at: string;
          id: string;
          location_id: string;
          product_id: string;
          quantity_delta: number;
          transaction_id: string;
          unit_cost_snapshot: number;
          value_delta: number;
        };
        ComputedFields: never;
        Insert: {
          allocation_id: string;
          batch_id?: string | null;
          created_at?: string;
          id?: string;
          location_id: string;
          product_id: string;
          quantity_delta: number;
          transaction_id: string;
          unit_cost_snapshot?: number;
          value_delta: number;
        };
        Update: {
          allocation_id?: string;
          batch_id?: string | null;
          created_at?: string;
          id?: string;
          location_id?: string;
          product_id?: string;
          quantity_delta?: number;
          transaction_id?: string;
          unit_cost_snapshot?: number;
          value_delta?: number;
        };
        Relationships: [
          {
            foreignKeyName: 'stock_movements_allocation_id_fkey';
            columns: ['allocation_id'];
            isOneToOne: true;
            referencedRelation: 'inventory_transaction_item_allocations';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'stock_movements_batch_id_fkey';
            columns: ['batch_id'];
            isOneToOne: false;
            referencedRelation: 'stock_batches';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'stock_movements_location_id_fkey';
            columns: ['location_id'];
            isOneToOne: false;
            referencedRelation: 'locations';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'stock_movements_product_id_fkey';
            columns: ['product_id'];
            isOneToOne: false;
            referencedRelation: 'products';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'stock_movements_transaction_id_fkey';
            columns: ['transaction_id'];
            isOneToOne: false;
            referencedRelation: 'inventory_transactions';
            referencedColumns: ['id'];
          },
        ];
      };
      suppliers: {
        Row: {
          address: string | null;
          contact_person: string | null;
          created_at: string;
          email: string | null;
          id: string;
          is_active: boolean;
          name: string;
          notes: string | null;
          phone: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          address?: string | null;
          contact_person?: string | null;
          created_at?: string;
          email?: string | null;
          id?: string;
          is_active?: boolean;
          name: string;
          notes?: string | null;
          phone?: string | null;
          updated_at?: string;
        };
        Update: {
          address?: string | null;
          contact_person?: string | null;
          created_at?: string;
          email?: string | null;
          id?: string;
          is_active?: boolean;
          name?: string;
          notes?: string | null;
          phone?: string | null;
          updated_at?: string;
        };
        Relationships: [];
      };
      units: {
        Row: {
          allows_decimal: boolean;
          code: string;
          created_at: string;
          dimension: string;
          id: string;
          is_active: boolean;
          name: string;
          symbol: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          allows_decimal?: boolean;
          code: string;
          created_at?: string;
          dimension: string;
          id?: string;
          is_active?: boolean;
          name: string;
          symbol: string;
          updated_at?: string;
        };
        Update: {
          allows_decimal?: boolean;
          code?: string;
          created_at?: string;
          dimension?: string;
          id?: string;
          is_active?: boolean;
          name?: string;
          symbol?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      rpc_cancel_or_finalize_import_job: {
        Args: { p_import_job_id: string; p_reason?: string };
        Returns: Json;
      };
      rpc_commit_import_chunk: {
        Args: {
          p_import_job_id: string;
          p_lease_token: string;
          p_max_groups?: number;
          p_max_rows?: number;
        };
        Returns: Json;
      };
      rpc_create_and_post_inventory_transaction: {
        Args: {
          p_idempotency_key: string;
          p_items: Json;
          p_location_id?: string;
          p_notes?: string;
          p_reason_code?: string;
          p_reference_number?: string;
          p_supplier_id?: string;
          p_transaction_type: string;
        };
        Returns: Json;
      };
      rpc_create_import_job: {
        Args: {
          p_duplicate_policy?: string;
          p_file_format: string;
          p_file_size_bytes: number;
          p_idempotency_key?: string;
          p_import_type: string;
          p_original_filename: string;
        };
        Returns: Json;
      };
      rpc_expire_stale_import_jobs: { Args: { p_limit?: number }; Returns: Json };
      rpc_export_dataset: {
        Args: {
          p_dataset: string;
          p_from?: string;
          p_include_archived?: boolean;
          p_limit?: number;
          p_location_id: string;
          p_to?: string;
        };
        Returns: Json;
      };
      rpc_fail_import_source_verification: {
        Args: { p_error_code: string; p_error_details?: Json; p_import_job_id: string };
        Returns: Json;
      };
      rpc_finalize_import_validation: { Args: { p_import_job_id: string }; Returns: Json };
      rpc_find_product_barcodes: {
        Args: { p_canonical_keys: string[]; p_legacy_raw: string[] };
        Returns: {
          barcode: string;
          canonical_key: string;
          name: string;
          product_id: string;
          sku: string;
          symbology: string;
        }[];
      };
      rpc_get_import_job_errors: {
        Args: {
          p_after_row_number?: number;
          p_import_job_id: string;
          p_limit?: number;
          p_status_filter?: string[];
        };
        Returns: Json;
      };
      rpc_get_system_operation_status: { Args: Record<PropertyKey, never>; Returns: Json };
      rpc_heartbeat_import_lease: {
        Args: { p_import_job_id: string; p_lease_seconds?: number; p_lease_token: string };
        Returns: Json;
      };
      rpc_mark_import_source_verified: {
        Args: { p_file_sha256: string; p_file_size_bytes: number; p_import_job_id: string };
        Returns: Json;
      };
      rpc_mark_import_storage_cleaned: { Args: { p_import_job_ids: string[] }; Returns: number };
      rpc_post_stock_count: {
        Args: { p_idempotency_key: string; p_notes?: string; p_stock_count_id: string };
        Returns: Json;
      };
      rpc_reconcile_inventory_balance: {
        Args: { p_location_id?: string; p_product_id?: string };
        Returns: Json;
      };
      rpc_reverse_inventory_transaction: {
        Args: {
          p_idempotency_key: string;
          p_notes?: string;
          p_original_transaction_id: string;
          p_reason_code: string;
        };
        Returns: Json;
      };
      rpc_set_feature_enabled: {
        Args: { p_config?: Json; p_enabled: boolean; p_feature_key: string };
        Returns: Json;
      };
      rpc_stage_import_rows: { Args: { p_import_job_id: string; p_rows: Json }; Returns: Json };
      rpc_start_import_processing: {
        Args: { p_import_job_id: string; p_lease_seconds?: number };
        Returns: Json;
      };
    };
    Enums: {
      [_ in never]: never;
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};

type DatabaseWithoutInternals = Omit<Database, '__InternalSupabase'>;

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, 'public'>];

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema['Tables'] & DefaultSchema['Views'])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables'] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Views'])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables'] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Views'])[TableName] extends {
      Row: infer R;
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema['Tables'] & DefaultSchema['Views'])
    ? (DefaultSchema['Tables'] & DefaultSchema['Views'])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R;
      }
      ? R
      : never
    : never;

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema['Tables'] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables']
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables'][TableName] extends {
      Insert: infer I;
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema['Tables']
    ? DefaultSchema['Tables'][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I;
      }
      ? I
      : never
    : never;

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema['Tables'] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables']
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables'][TableName] extends {
      Update: infer U;
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema['Tables']
    ? DefaultSchema['Tables'][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U;
      }
      ? U
      : never
    : never;

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    keyof DefaultSchema['Enums'] | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions['schema']]['Enums']
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions['schema']]['Enums'][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema['Enums']
    ? DefaultSchema['Enums'][DefaultSchemaEnumNameOrOptions]
    : never;

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    keyof DefaultSchema['CompositeTypes'] | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions['schema']]['CompositeTypes']
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions['schema']]['CompositeTypes'][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema['CompositeTypes']
    ? DefaultSchema['CompositeTypes'][PublicCompositeTypeNameOrOptions]
    : never;

export const Constants = {
  public: {
    Enums: {},
  },
} as const;
