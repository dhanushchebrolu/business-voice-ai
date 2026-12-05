export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.5";
  };
  public: {
    Tables: {
      admin_support_sessions: {
        Row: {
          admin_email: string | null;
          admin_user_id: string;
          ended_at: string | null;
          expires_at: string;
          id: string;
          ip_address: string | null;
          organization_id: string;
          reason: string | null;
          started_at: string;
          token_hash: string;
          user_agent: string | null;
        };
        Insert: {
          admin_email?: string | null;
          admin_user_id: string;
          ended_at?: string | null;
          expires_at: string;
          id?: string;
          ip_address?: string | null;
          organization_id: string;
          reason?: string | null;
          started_at?: string;
          token_hash: string;
          user_agent?: string | null;
        };
        Update: {
          admin_email?: string | null;
          admin_user_id?: string;
          ended_at?: string | null;
          expires_at?: string;
          id?: string;
          ip_address?: string | null;
          organization_id?: string;
          reason?: string | null;
          started_at?: string;
          token_hash?: string;
          user_agent?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "admin_support_sessions_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      agent_voice_language_settings: {
        Row: {
          agent_config_id: string;
          allowed_languages: string[];
          applied_at: string | null;
          applied_by: string | null;
          applied_sarvam_app_version: number | null;
          applied_sarvam_app_id: string | null;
          auto_language_switch: boolean;
          created_at: string;
          default_language: string;
          id: string;
          organization_id: string;
          sarvam_voice_internal_id: string;
          sarvam_voice_name: string;
          status: string;
          updated_at: string;
          updated_by: string | null;
        };
        Insert: {
          agent_config_id: string;
          allowed_languages: string[];
          applied_at?: string | null;
          applied_by?: string | null;
          applied_sarvam_app_version?: number | null;
          applied_sarvam_app_id?: string | null;
          auto_language_switch?: boolean;
          created_at?: string;
          default_language: string;
          id?: string;
          organization_id: string;
          sarvam_voice_internal_id: string;
          sarvam_voice_name: string;
          status?: string;
          updated_at?: string;
          updated_by?: string | null;
        };
        Update: {
          agent_config_id?: string;
          allowed_languages?: string[];
          applied_at?: string | null;
          applied_by?: string | null;
          applied_sarvam_app_version?: number | null;
          applied_sarvam_app_id?: string | null;
          auto_language_switch?: boolean;
          created_at?: string;
          default_language?: string;
          id?: string;
          organization_id?: string;
          sarvam_voice_internal_id?: string;
          sarvam_voice_name?: string;
          status?: string;
          updated_at?: string;
          updated_by?: string | null;
        };
        Relationships: [];
      };
      agent_configs: {
        Row: {
          active_version: number;
          advanced_mode: boolean;
          after_hours_behavior: string;
          agent_name: string;
          business_id: string;
          capabilities: Json;
          created_at: string;
          custom_personality: string | null;
          employee_type: string;
          sarvam_application_id: string | null;
          extra_languages: string[];
          greetings: Json;
          id: string;
          sarvam_outbound_max_call_seconds: number | null;
          multilingual: boolean;
          objectives: string[];
          organization_id: string;
          persona: string;
          primary_language: string;
          sarvam_app_id: string | null;
          sarvam_app_version: number | null;
          sarvam_outbound_ready_app_id: string | null;
          sarvam_outbound_ready_version: number | null;
          sarvam_outbound_app_id: string | null;
          sarvam_outbound_app_version: number | null;
          sarvam_outbound_registered_at: string | null;
          sarvam_outbound_registered_by: string | null;
          speaking_pace: number;
          status: string;
          transfer_number: string | null;
          transfer_verification_interaction_id: string | null;
          transfer_verified_at: string | null;
          transfer_verified_number: string | null;
          updated_at: string;
          voice_id: string;
        };
        Insert: {
          active_version?: number;
          advanced_mode?: boolean;
          after_hours_behavior?: string;
          agent_name?: string;
          business_id: string;
          capabilities?: Json;
          created_at?: string;
          custom_personality?: string | null;
          employee_type?: string;
          sarvam_application_id?: string | null;
          extra_languages?: string[];
          greetings?: Json;
          id?: string;
          sarvam_outbound_max_call_seconds?: number | null;
          multilingual?: boolean;
          objectives?: string[];
          organization_id: string;
          persona?: string;
          primary_language?: string;
          sarvam_app_id?: string | null;
          sarvam_app_version?: number | null;
          sarvam_outbound_ready_app_id?: string | null;
          sarvam_outbound_ready_version?: number | null;
          sarvam_outbound_app_id?: string | null;
          sarvam_outbound_app_version?: number | null;
          sarvam_outbound_registered_at?: string | null;
          sarvam_outbound_registered_by?: string | null;
          speaking_pace?: number;
          status?: string;
          transfer_number?: string | null;
          transfer_verification_interaction_id?: string | null;
          transfer_verified_at?: string | null;
          transfer_verified_number?: string | null;
          updated_at?: string;
          voice_id?: string;
        };
        Update: {
          active_version?: number;
          advanced_mode?: boolean;
          after_hours_behavior?: string;
          agent_name?: string;
          business_id?: string;
          capabilities?: Json;
          created_at?: string;
          custom_personality?: string | null;
          employee_type?: string;
          sarvam_application_id?: string | null;
          extra_languages?: string[];
          greetings?: Json;
          id?: string;
          sarvam_outbound_max_call_seconds?: number | null;
          multilingual?: boolean;
          objectives?: string[];
          organization_id?: string;
          persona?: string;
          primary_language?: string;
          sarvam_app_id?: string | null;
          sarvam_app_version?: number | null;
          sarvam_outbound_ready_app_id?: string | null;
          sarvam_outbound_ready_version?: number | null;
          sarvam_outbound_app_id?: string | null;
          sarvam_outbound_app_version?: number | null;
          sarvam_outbound_registered_at?: string | null;
          sarvam_outbound_registered_by?: string | null;
          speaking_pace?: number;
          status?: string;
          transfer_number?: string | null;
          transfer_verification_interaction_id?: string | null;
          transfer_verified_at?: string | null;
          transfer_verified_number?: string | null;
          updated_at?: string;
          voice_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "agent_configs_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: true;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "agent_configs_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      agent_versions: {
        Row: {
          business_id: string;
          change_note: string | null;
          created_at: string;
          created_by: string | null;
          id: string;
          instructions: string;
          organization_id: string;
          snapshot: Json;
          status: string;
          version: number;
        };
        Insert: {
          business_id: string;
          change_note?: string | null;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          instructions: string;
          organization_id: string;
          snapshot: Json;
          status?: string;
          version: number;
        };
        Update: {
          business_id?: string;
          change_note?: string | null;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          instructions?: string;
          organization_id?: string;
          snapshot?: Json;
          status?: string;
          version?: number;
        };
        Relationships: [
          {
            foreignKeyName: "agent_versions_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "agent_versions_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      audit_logs: {
        Row: {
          action: string;
          admin_email: string | null;
          admin_user_id: string | null;
          created_at: string;
          entity_id: string | null;
          entity_type: string;
          id: string;
          ip_address: string | null;
          new_value: Json | null;
          old_value: Json | null;
          organization_id: string | null;
          reason: string | null;
        };
        Insert: {
          action: string;
          admin_email?: string | null;
          admin_user_id?: string | null;
          created_at?: string;
          entity_id?: string | null;
          entity_type: string;
          id?: string;
          ip_address?: string | null;
          new_value?: Json | null;
          old_value?: Json | null;
          organization_id?: string | null;
          reason?: string | null;
        };
        Update: {
          action?: string;
          admin_email?: string | null;
          admin_user_id?: string | null;
          created_at?: string;
          entity_id?: string | null;
          entity_type?: string;
          id?: string;
          ip_address?: string | null;
          new_value?: Json | null;
          old_value?: Json | null;
          organization_id?: string | null;
          reason?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "audit_logs_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      business_hours: {
        Row: {
          business_id: string;
          created_at: string;
          day_of_week: number;
          id: string;
          intervals: Json;
          is_closed: boolean;
          organization_id: string;
          updated_at: string;
        };
        Insert: {
          business_id: string;
          created_at?: string;
          day_of_week: number;
          id?: string;
          intervals?: Json;
          is_closed?: boolean;
          organization_id: string;
          updated_at?: string;
        };
        Update: {
          business_id?: string;
          created_at?: string;
          day_of_week?: number;
          id?: string;
          intervals?: Json;
          is_closed?: boolean;
          organization_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "business_hours_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "business_hours_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      business_rules: {
        Row: {
          business_id: string;
          created_at: string;
          id: string;
          is_active: boolean;
          organization_id: string;
          priority: number;
          rule: string;
          updated_at: string;
        };
        Insert: {
          business_id: string;
          created_at?: string;
          id?: string;
          is_active?: boolean;
          organization_id: string;
          priority?: number;
          rule: string;
          updated_at?: string;
        };
        Update: {
          business_id?: string;
          created_at?: string;
          id?: string;
          is_active?: boolean;
          organization_id?: string;
          priority?: number;
          rule?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "business_rules_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "business_rules_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      businesses: {
        Row: {
          address: string | null;
          business_type: string;
          city: string | null;
          country: string | null;
          created_at: string;
          currency: string;
          default_appointment_duration_minutes: number;
          description: string | null;
          email: string | null;
          facebook: string | null;
          id: string;
          instagram: string | null;
          is_demo: boolean;
          maps_url: string | null;
          name: string;
          organization_id: string;
          postal_code: string | null;
          primary_phone: string | null;
          secondary_phone: string | null;
          state: string | null;
          timezone: string;
          updated_at: string;
          website: string | null;
          whatsapp: string | null;
        };
        Insert: {
          address?: string | null;
          business_type?: string;
          city?: string | null;
          country?: string | null;
          created_at?: string;
          currency?: string;
          default_appointment_duration_minutes?: number;
          description?: string | null;
          email?: string | null;
          facebook?: string | null;
          id?: string;
          instagram?: string | null;
          is_demo?: boolean;
          maps_url?: string | null;
          name: string;
          organization_id: string;
          postal_code?: string | null;
          primary_phone?: string | null;
          secondary_phone?: string | null;
          state?: string | null;
          timezone?: string;
          updated_at?: string;
          website?: string | null;
          whatsapp?: string | null;
        };
        Update: {
          address?: string | null;
          business_type?: string;
          city?: string | null;
          country?: string | null;
          created_at?: string;
          currency?: string;
          default_appointment_duration_minutes?: number;
          description?: string | null;
          email?: string | null;
          facebook?: string | null;
          id?: string;
          instagram?: string | null;
          is_demo?: boolean;
          maps_url?: string | null;
          name?: string;
          organization_id?: string;
          postal_code?: string | null;
          primary_phone?: string | null;
          secondary_phone?: string | null;
          state?: string | null;
          timezone?: string;
          updated_at?: string;
          website?: string | null;
          whatsapp?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "businesses_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      call_analyses: {
        Row: {
          analysis: Json;
          analyzed_at: string | null;
          attempts: number;
          call_id: string;
          campaign_contact_id: string | null;
          campaign_id: string | null;
          created_at: string;
          id: string;
          last_error: string | null;
          model: string | null;
          organization_id: string;
          source: string;
          status: string;
          updated_at: string;
        };
        Insert: {
          analysis: Json;
          analyzed_at?: string | null;
          attempts?: number;
          call_id: string;
          campaign_contact_id?: string | null;
          campaign_id?: string | null;
          created_at?: string;
          id?: string;
          last_error?: string | null;
          model?: string | null;
          organization_id: string;
          source: string;
          status: string;
          updated_at?: string;
        };
        Update: {
          analysis?: Json;
          analyzed_at?: string | null;
          attempts?: number;
          call_id?: string;
          campaign_contact_id?: string | null;
          campaign_id?: string | null;
          created_at?: string;
          id?: string;
          last_error?: string | null;
          model?: string | null;
          organization_id?: string;
          source?: string;
          status?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      call_logs: {
        Row: {
          dial_authorized_at: string | null;
          agent_version: number | null;
          answered_at: string | null;
          business_id: string | null;
          caller_name: string | null;
          caller_number: string | null;
          campaign_contact_id: string | null;
          campaign_context_snapshot: Json | null;
          campaign_id: string | null;
          contact_id: string | null;
          created_at: string;
          customer_charge: number;
          currency: string;
          destination_number: string | null;
          direction: string;
          duration_seconds: number;
          ended_at: string | null;
          failure_reason: string | null;
          gross_profit: number | null;
          id: string;
          billing_cap_minutes: number | null;
          billing_hold: string | null;
          billing_rate_per_minute: number | null;
          idempotency_key: string | null;
          language: string | null;
          lead_score: string | null;
          organization_id: string;
          outcome: string | null;
          phone_number_id: string | null;
          provider: string;
          provider_call_id: string | null;
          provider_cost: number;
          provider_metadata: Json;
          recording_url: string | null;
          retry_attempt: number;
          started_at: string;
          status: string;
          summary: string | null;
          transcript: Json | null;
          updated_at: string;
          billing_applied_at: string | null;
          campaign_applied_at: string | null;
          final_agent_variables: Json | null;
          finalization_attempts: number;
          finalization_error: string | null;
          finalization_lease_expires_at: string | null;
          finalization_lease_token: string | null;
          finalization_next_at: string | null;
          finalization_state: string | null;
          resolution_conflict: boolean;
          resolution_source: string | null;
          resolved_by: string | null;
        };
        Insert: {
          dial_authorized_at?: string | null;
          agent_version?: number | null;
          answered_at?: string | null;
          business_id?: string | null;
          caller_name?: string | null;
          caller_number?: string | null;
          campaign_contact_id?: string | null;
          campaign_context_snapshot?: Json | null;
          campaign_id?: string | null;
          contact_id?: string | null;
          created_at?: string;
          customer_charge?: number;
          currency?: string;
          destination_number?: string | null;
          direction?: string;
          duration_seconds?: number;
          ended_at?: string | null;
          failure_reason?: string | null;
          id?: string;
          billing_cap_minutes?: number | null;
          billing_hold?: string | null;
          billing_rate_per_minute?: number | null;
          idempotency_key?: string | null;
          language?: string | null;
          lead_score?: string | null;
          organization_id: string;
          outcome?: string | null;
          phone_number_id?: string | null;
          provider?: string;
          provider_call_id?: string | null;
          provider_cost?: number;
          provider_metadata?: Json;
          recording_url?: string | null;
          retry_attempt?: number;
          started_at?: string;
          status?: string;
          summary?: string | null;
          transcript?: Json | null;
          updated_at?: string;
          billing_applied_at?: string | null;
          campaign_applied_at?: string | null;
          final_agent_variables?: Json | null;
          finalization_attempts?: number;
          finalization_error?: string | null;
          finalization_lease_expires_at?: string | null;
          finalization_lease_token?: string | null;
          finalization_next_at?: string | null;
          finalization_state?: string | null;
          resolution_conflict?: boolean;
          resolution_source?: string | null;
          resolved_by?: string | null;
        };
        Update: {
          dial_authorized_at?: string | null;
          agent_version?: number | null;
          answered_at?: string | null;
          business_id?: string | null;
          caller_name?: string | null;
          caller_number?: string | null;
          campaign_contact_id?: string | null;
          campaign_context_snapshot?: Json | null;
          campaign_id?: string | null;
          contact_id?: string | null;
          created_at?: string;
          customer_charge?: number;
          currency?: string;
          destination_number?: string | null;
          direction?: string;
          duration_seconds?: number;
          ended_at?: string | null;
          failure_reason?: string | null;
          id?: string;
          billing_cap_minutes?: number | null;
          billing_hold?: string | null;
          billing_rate_per_minute?: number | null;
          idempotency_key?: string | null;
          language?: string | null;
          lead_score?: string | null;
          organization_id?: string;
          outcome?: string | null;
          phone_number_id?: string | null;
          provider?: string;
          provider_call_id?: string | null;
          provider_cost?: number;
          provider_metadata?: Json;
          recording_url?: string | null;
          retry_attempt?: number;
          started_at?: string;
          status?: string;
          summary?: string | null;
          transcript?: Json | null;
          updated_at?: string;
          billing_applied_at?: string | null;
          campaign_applied_at?: string | null;
          final_agent_variables?: Json | null;
          finalization_attempts?: number;
          finalization_error?: string | null;
          finalization_lease_expires_at?: string | null;
          finalization_lease_token?: string | null;
          finalization_next_at?: string | null;
          finalization_state?: string | null;
          resolution_conflict?: boolean;
          resolution_source?: string | null;
          resolved_by?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "call_logs_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "call_logs_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "call_logs_phone_number_id_fkey";
            columns: ["phone_number_id"];
            isOneToOne: false;
            referencedRelation: "phone_numbers";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "call_logs_campaign_id_fkey";
            columns: ["campaign_id"];
            isOneToOne: false;
            referencedRelation: "campaigns";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "call_logs_campaign_contact_id_fkey";
            columns: ["campaign_contact_id"];
            isOneToOne: false;
            referencedRelation: "campaign_contacts";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "call_logs_contact_id_fkey";
            columns: ["contact_id"];
            isOneToOne: false;
            referencedRelation: "contacts";
            referencedColumns: ["id"];
          },
        ];
      };
      campaigns: {
        Row: {
          agent_config_id: string | null;
          business_id: string | null;
          call_instructions: string | null;
          budget_limit: number | null;
          context: Json | null;
          context_reviewed_at: string | null;
          context_reviewed_by: string | null;
          context_version: number | null;
          idempotency_key: string | null;
          description: string | null;
          cancelled_at: string | null;
          completed_at: string | null;
          created_at: string;
          created_by: string | null;
          dispatch_mode: string;
          id: string;
          language: string | null;
          launched_at: string | null;
          max_attempts: number;
          name: string;
          objective: string | null;
          organization_id: string;
          output_variable_defs: Json;
          paused_at: string | null;
          phone_number_id: string | null;
          provider_campaign_id: string | null;
          provider_cohort_id: string | null;
          retry_after_minutes: number;
          retry_statuses: string[];
          schedule: Json;
          status: string;
          updated_at: string;
          variable_mapping: Json;
          voice_id: string | null;
        };
        Insert: {
          agent_config_id?: string | null;
          business_id?: string | null;
          call_instructions?: string | null;
          budget_limit?: number | null;
          context?: Json | null;
          context_reviewed_at?: string | null;
          context_reviewed_by?: string | null;
          context_version?: number | null;
          idempotency_key?: string | null;
          description?: string | null;
          cancelled_at?: string | null;
          completed_at?: string | null;
          created_at?: string;
          created_by?: string | null;
          dispatch_mode?: string;
          id?: string;
          language?: string | null;
          launched_at?: string | null;
          max_attempts?: number;
          name: string;
          objective?: string | null;
          organization_id: string;
          output_variable_defs?: Json;
          paused_at?: string | null;
          phone_number_id?: string | null;
          provider_campaign_id?: string | null;
          provider_cohort_id?: string | null;
          retry_after_minutes?: number;
          retry_statuses?: string[];
          schedule?: Json;
          status?: string;
          updated_at?: string;
          variable_mapping?: Json;
          voice_id?: string | null;
        };
        Update: {
          agent_config_id?: string | null;
          business_id?: string | null;
          call_instructions?: string | null;
          budget_limit?: number | null;
          context?: Json | null;
          context_reviewed_at?: string | null;
          context_reviewed_by?: string | null;
          context_version?: number | null;
          idempotency_key?: string | null;
          description?: string | null;
          cancelled_at?: string | null;
          completed_at?: string | null;
          created_at?: string;
          created_by?: string | null;
          dispatch_mode?: string;
          id?: string;
          language?: string | null;
          launched_at?: string | null;
          max_attempts?: number;
          name?: string;
          objective?: string | null;
          organization_id?: string;
          output_variable_defs?: Json;
          paused_at?: string | null;
          phone_number_id?: string | null;
          provider_campaign_id?: string | null;
          provider_cohort_id?: string | null;
          retry_after_minutes?: number;
          retry_statuses?: string[];
          schedule?: Json;
          status?: string;
          updated_at?: string;
          variable_mapping?: Json;
          voice_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "campaigns_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "campaigns_agent_config_id_fkey";
            columns: ["agent_config_id"];
            isOneToOne: false;
            referencedRelation: "agent_configs";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "campaigns_phone_number_id_fkey";
            columns: ["phone_number_id"];
            isOneToOne: false;
            referencedRelation: "phone_numbers";
            referencedColumns: ["id"];
          },
        ];
      };
      campaign_contacts: {
        Row: {
          attempts: number;
          call_id: string | null;
          campaign_id: string;
          contact_id: string;
          created_at: string;
          id: string;
          next_attempt_at: string | null;
          organization_id: string;
          outcome: string | null;
          output_variables: Json;
          status: string;
          updated_at: string;
          variables: Json;
          current_call_id: string | null;
          excluded_reason: string | null;
        };
        Insert: {
          attempts?: number;
          call_id?: string | null;
          campaign_id: string;
          contact_id: string;
          created_at?: string;
          id?: string;
          next_attempt_at?: string | null;
          organization_id: string;
          outcome?: string | null;
          output_variables?: Json;
          status?: string;
          updated_at?: string;
          variables?: Json;
          current_call_id?: string | null;
          excluded_reason?: string | null;
        };
        Update: {
          attempts?: number;
          call_id?: string | null;
          campaign_id?: string;
          contact_id?: string;
          created_at?: string;
          id?: string;
          next_attempt_at?: string | null;
          organization_id?: string;
          outcome?: string | null;
          output_variables?: Json;
          status?: string;
          updated_at?: string;
          variables?: Json;
          current_call_id?: string | null;
          excluded_reason?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "campaign_contacts_campaign_id_fkey";
            columns: ["campaign_id", "organization_id"];
            isOneToOne: false;
            referencedRelation: "campaigns";
            referencedColumns: ["id", "organization_id"];
          },
          {
            foreignKeyName: "campaign_contacts_contact_id_fkey";
            columns: ["contact_id", "organization_id"];
            isOneToOne: false;
            referencedRelation: "contacts";
            referencedColumns: ["id", "organization_id"];
          },
          {
            foreignKeyName: "campaign_contacts_call_id_fkey";
            columns: ["call_id"];
            isOneToOne: false;
            referencedRelation: "call_logs";
            referencedColumns: ["id"];
          },
        ];
      };
      campaign_uploads: {
        Row: {
          campaign_id: string;
          created_at: string;
          created_by: string | null;
          duplicate_rows: number;
          enrolled_rows: number | null;
          already_in_campaign_rows: number | null;
          opted_out_rows: number | null;
          idempotency_key: string | null;
          filename: string | null;
          id: string;
          invalid_rows: number;
          organization_id: string;
          total_rows: number;
          valid_rows: number;
        };
        Insert: {
          campaign_id: string;
          created_at?: string;
          created_by?: string | null;
          duplicate_rows?: number;
          enrolled_rows?: number | null;
          already_in_campaign_rows?: number | null;
          opted_out_rows?: number | null;
          idempotency_key?: string | null;
          filename?: string | null;
          id?: string;
          invalid_rows?: number;
          organization_id: string;
          total_rows?: number;
          valid_rows?: number;
        };
        Update: {
          campaign_id?: string;
          created_at?: string;
          created_by?: string | null;
          duplicate_rows?: number;
          enrolled_rows?: number | null;
          already_in_campaign_rows?: number | null;
          opted_out_rows?: number | null;
          idempotency_key?: string | null;
          filename?: string | null;
          id?: string;
          invalid_rows?: number;
          organization_id?: string;
          total_rows?: number;
          valid_rows?: number;
        };
        Relationships: [
          {
            foreignKeyName: "campaign_uploads_campaign_id_fkey";
            columns: ["campaign_id", "organization_id"];
            isOneToOne: false;
            referencedRelation: "campaigns";
            referencedColumns: ["id", "organization_id"];
          },
        ];
      };
      contacts: {
        Row: {
          business_id: string | null;
          created_at: string;
          custom_fields: Json;
          email: string | null;
          id: string;
          name: string | null;
          opted_out: boolean;
          opted_out_at: string | null;
          opted_out_reason: string | null;
          organization_id: string;
          phone: string;
          source: string;
          updated_at: string;
        };
        Insert: {
          business_id?: string | null;
          created_at?: string;
          custom_fields?: Json;
          email?: string | null;
          id?: string;
          name?: string | null;
          opted_out?: boolean;
          opted_out_at?: string | null;
          opted_out_reason?: string | null;
          organization_id: string;
          phone: string;
          source?: string;
          updated_at?: string;
        };
        Update: {
          business_id?: string | null;
          created_at?: string;
          custom_fields?: Json;
          email?: string | null;
          id?: string;
          name?: string | null;
          opted_out?: boolean;
          opted_out_at?: string | null;
          opted_out_reason?: string | null;
          organization_id?: string;
          phone?: string;
          source?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "contacts_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      crm_notes: {
        Row: {
          admin_email: string | null;
          admin_user_id: string | null;
          body: string;
          created_at: string;
          follow_up_at: string | null;
          id: string;
          organization_id: string;
        };
        Insert: {
          admin_email?: string | null;
          admin_user_id?: string | null;
          body: string;
          created_at?: string;
          follow_up_at?: string | null;
          id?: string;
          organization_id: string;
        };
        Update: {
          admin_email?: string | null;
          admin_user_id?: string | null;
          body?: string;
          created_at?: string;
          follow_up_at?: string | null;
          id?: string;
          organization_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "crm_notes_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      customer_events: {
        Row: {
          actor_email: string | null;
          created_at: string;
          detail: string | null;
          id: string;
          kind: string;
          metadata: Json;
          organization_id: string;
          title: string;
        };
        Insert: {
          actor_email?: string | null;
          created_at?: string;
          detail?: string | null;
          id?: string;
          kind: string;
          metadata?: Json;
          organization_id: string;
          title: string;
        };
        Update: {
          actor_email?: string | null;
          created_at?: string;
          detail?: string | null;
          id?: string;
          kind?: string;
          metadata?: Json;
          organization_id?: string;
          title?: string;
        };
        Relationships: [
          {
            foreignKeyName: "customer_events_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      faqs: {
        Row: {
          answer: string;
          business_id: string;
          category: string | null;
          created_at: string;
          id: string;
          is_active: boolean;
          organization_id: string;
          question: string;
          sort_order: number;
          updated_at: string;
        };
        Insert: {
          answer: string;
          business_id: string;
          category?: string | null;
          created_at?: string;
          id?: string;
          is_active?: boolean;
          organization_id: string;
          question: string;
          sort_order?: number;
          updated_at?: string;
        };
        Update: {
          answer?: string;
          business_id?: string;
          category?: string | null;
          created_at?: string;
          id?: string;
          is_active?: boolean;
          organization_id?: string;
          question?: string;
          sort_order?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "faqs_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "faqs_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      invoices: {
        Row: {
          amount: number;
          currency: string;
          id: string;
          issued_at: string;
          line_items: Json;
          number: string;
          organization_id: string;
          paid_at: string | null;
          payment_id: string | null;
          status: string;
        };
        Insert: {
          amount: number;
          currency?: string;
          id?: string;
          issued_at?: string;
          line_items?: Json;
          number: string;
          organization_id: string;
          paid_at?: string | null;
          payment_id?: string | null;
          status?: string;
        };
        Update: {
          amount?: number;
          currency?: string;
          id?: string;
          issued_at?: string;
          line_items?: Json;
          number?: string;
          organization_id?: string;
          paid_at?: string | null;
          payment_id?: string | null;
          status?: string;
        };
        Relationships: [
          {
            foreignKeyName: "invoices_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "invoices_payment_id_fkey";
            columns: ["payment_id"];
            isOneToOne: false;
            referencedRelation: "payments";
            referencedColumns: ["id"];
          },
        ];
      };
      jobs: {
        Row: {
          attempts: number;
          completed_at: string | null;
          created_at: string;
          dead_at: string | null;
          id: string;
          idempotency_key: string;
          kind: string;
          last_error: string | null;
          locked_by: string | null;
          locked_until: string | null;
          max_attempts: number;
          organization_id: string | null;
          payload: Json;
          result: Json | null;
          run_at: string;
          started_at: string | null;
          status: string;
          updated_at: string;
        };
        Insert: {
          attempts?: number;
          completed_at?: string | null;
          created_at?: string;
          dead_at?: string | null;
          id?: string;
          idempotency_key: string;
          kind: string;
          last_error?: string | null;
          locked_by?: string | null;
          locked_until?: string | null;
          max_attempts?: number;
          organization_id?: string | null;
          payload?: Json;
          result?: Json | null;
          run_at?: string;
          started_at?: string | null;
          status?: string;
          updated_at?: string;
        };
        Update: {
          attempts?: number;
          completed_at?: string | null;
          created_at?: string;
          dead_at?: string | null;
          id?: string;
          idempotency_key?: string;
          kind?: string;
          last_error?: string | null;
          locked_by?: string | null;
          locked_until?: string | null;
          max_attempts?: number;
          organization_id?: string | null;
          payload?: Json;
          result?: Json | null;
          run_at?: string;
          started_at?: string | null;
          status?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      knowledge_documents: {
        Row: {
          business_id: string;
          content: string | null;
          created_at: string;
          error: string | null;
          id: string;
          organization_id: string;
          source_type: string;
          source_url: string | null;
          status: string;
          storage_path: string | null;
          title: string;
          updated_at: string;
        };
        Insert: {
          business_id: string;
          content?: string | null;
          created_at?: string;
          error?: string | null;
          id?: string;
          organization_id: string;
          source_type?: string;
          source_url?: string | null;
          status?: string;
          storage_path?: string | null;
          title: string;
          updated_at?: string;
        };
        Update: {
          business_id?: string;
          content?: string | null;
          created_at?: string;
          error?: string | null;
          id?: string;
          organization_id?: string;
          source_type?: string;
          source_url?: string | null;
          status?: string;
          storage_path?: string | null;
          title?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "knowledge_documents_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "knowledge_documents_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      leads: {
        Row: {
          agent_config_id: string | null;
          enquiry_question: string | null;
          handoff_at: string | null;
          handoff_consent: string | null;
          interaction_id: string | null;
          transfer_outcome: string | null;
          transfer_attempts: number;
          transfer_checked_at: string | null;
          transfer_end_reason: string | null;
          transfer_leg_status: string | null;
          unanswered_reason: string | null;
          asked_about: string | null;
          business_id: string | null;
          call_id: string | null;
          campaign_id: string | null;
          contact_id: string | null;
          created_at: string;
          email: string | null;
          id: string;
          name: string | null;
          notes: string | null;
          organization_id: string;
          phone: string | null;
          score: string;
          source: string;
          status: string;
          updated_at: string;
        };
        Insert: {
          agent_config_id?: string | null;
          enquiry_question?: string | null;
          handoff_at?: string | null;
          handoff_consent?: string | null;
          interaction_id?: string | null;
          transfer_outcome?: string | null;
          transfer_attempts?: number;
          transfer_checked_at?: string | null;
          transfer_end_reason?: string | null;
          transfer_leg_status?: string | null;
          unanswered_reason?: string | null;
          asked_about?: string | null;
          business_id?: string | null;
          call_id?: string | null;
          campaign_id?: string | null;
          contact_id?: string | null;
          created_at?: string;
          email?: string | null;
          id?: string;
          name?: string | null;
          notes?: string | null;
          organization_id: string;
          phone?: string | null;
          score?: string;
          source?: string;
          status?: string;
          updated_at?: string;
        };
        Update: {
          agent_config_id?: string | null;
          enquiry_question?: string | null;
          handoff_at?: string | null;
          handoff_consent?: string | null;
          interaction_id?: string | null;
          transfer_outcome?: string | null;
          transfer_attempts?: number;
          transfer_checked_at?: string | null;
          transfer_end_reason?: string | null;
          transfer_leg_status?: string | null;
          unanswered_reason?: string | null;
          asked_about?: string | null;
          business_id?: string | null;
          call_id?: string | null;
          campaign_id?: string | null;
          contact_id?: string | null;
          created_at?: string;
          email?: string | null;
          id?: string;
          name?: string | null;
          notes?: string | null;
          organization_id?: string;
          phone?: string | null;
          score?: string;
          source?: string;
          status?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "leads_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "leads_call_id_fkey";
            columns: ["call_id"];
            isOneToOne: false;
            referencedRelation: "call_logs";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "leads_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "leads_campaign_id_fkey";
            columns: ["campaign_id"];
            isOneToOne: false;
            referencedRelation: "campaigns";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "leads_contact_id_fkey";
            columns: ["contact_id"];
            isOneToOne: false;
            referencedRelation: "contacts";
            referencedColumns: ["id"];
          },
        ];
      };
      notifications: {
        Row: {
          body: string | null;
          created_at: string;
          dedupe_key: string | null;
          id: string;
          kind: string;
          organization_id: string;
          read_at: string | null;
          title: string;
        };
        Insert: {
          body?: string | null;
          created_at?: string;
          dedupe_key?: string | null;
          id?: string;
          kind?: string;
          organization_id: string;
          read_at?: string | null;
          title: string;
        };
        Update: {
          body?: string | null;
          created_at?: string;
          dedupe_key?: string | null;
          id?: string;
          kind?: string;
          organization_id?: string;
          read_at?: string | null;
          title?: string;
        };
        Relationships: [
          {
            foreignKeyName: "notifications_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      organization_entitlements: {
        Row: {
          active: boolean;
          feature: string;
          granted_at: string;
          granted_by: string | null;
          granted_by_email: string | null;
          id: string;
          organization_id: string;
          reason: string | null;
          revoked_at: string | null;
          revoked_by: string | null;
          revoked_by_email: string | null;
          source: Database["public"]["Enums"]["entitlement_source"];
          updated_at: string;
        };
        Insert: {
          active?: boolean;
          feature: string;
          granted_at?: string;
          granted_by?: string | null;
          granted_by_email?: string | null;
          id?: string;
          organization_id: string;
          reason?: string | null;
          revoked_at?: string | null;
          revoked_by?: string | null;
          revoked_by_email?: string | null;
          source: Database["public"]["Enums"]["entitlement_source"];
          updated_at?: string;
        };
        Update: {
          active?: boolean;
          feature?: string;
          granted_at?: string;
          granted_by?: string | null;
          granted_by_email?: string | null;
          id?: string;
          organization_id?: string;
          reason?: string | null;
          revoked_at?: string | null;
          revoked_by?: string | null;
          revoked_by_email?: string | null;
          source?: Database["public"]["Enums"]["entitlement_source"];
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "organization_entitlements_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      organization_feature_locks: {
        Row: {
          created_at: string;
          feature: string;
          id: string;
          locked: boolean;
          note: string | null;
          organization_id: string;
          updated_at: string;
          updated_by: string | null;
        };
        Insert: {
          created_at?: string;
          feature: string;
          id?: string;
          locked?: boolean;
          note?: string | null;
          organization_id: string;
          updated_at?: string;
          updated_by?: string | null;
        };
        Update: {
          created_at?: string;
          feature?: string;
          id?: string;
          locked?: boolean;
          note?: string | null;
          organization_id?: string;
          updated_at?: string;
          updated_by?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "organization_feature_locks_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      organization_invitations: {
        Row: {
          accepted_at: string | null;
          accepted_by: string | null;
          created_at: string;
          created_by: string | null;
          email: string;
          expires_at: string;
          failed_attempts: number;
          id: string;
          last_sent_at: string | null;
          locked_until: string | null;
          organization_id: string;
          pin_hash: string | null;
          revoked_at: string | null;
          token_hash: string;
          updated_at: string;
        };
        Insert: {
          accepted_at?: string | null;
          accepted_by?: string | null;
          created_at?: string;
          created_by?: string | null;
          email: string;
          expires_at: string;
          failed_attempts?: number;
          id?: string;
          last_sent_at?: string | null;
          locked_until?: string | null;
          organization_id: string;
          pin_hash?: string | null;
          revoked_at?: string | null;
          token_hash: string;
          updated_at?: string;
        };
        Update: {
          accepted_at?: string | null;
          accepted_by?: string | null;
          created_at?: string;
          created_by?: string | null;
          email?: string;
          expires_at?: string;
          failed_attempts?: number;
          id?: string;
          last_sent_at?: string | null;
          locked_until?: string | null;
          organization_id?: string;
          pin_hash?: string | null;
          revoked_at?: string | null;
          token_hash?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "organization_invitations_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      organization_members: {
        Row: {
          created_at: string;
          id: string;
          invited_email: string | null;
          organization_id: string;
          role: Database["public"]["Enums"]["member_role"];
          user_id: string;
        };
        Insert: {
          created_at?: string;
          id?: string;
          invited_email?: string | null;
          organization_id: string;
          role?: Database["public"]["Enums"]["member_role"];
          user_id: string;
        };
        Update: {
          created_at?: string;
          id?: string;
          invited_email?: string | null;
          organization_id?: string;
          role?: Database["public"]["Enums"]["member_role"];
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "organization_members_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      organization_pricing_overrides: {
        Row: {
          created_at: string;
          customer_amount: number | null;
          id: string;
          key: string;
          note: string | null;
          organization_id: string;
          provider_cost: number | null;
          updated_at: string;
          updated_by: string | null;
        };
        Insert: {
          created_at?: string;
          customer_amount?: number | null;
          id?: string;
          key: string;
          note?: string | null;
          organization_id: string;
          provider_cost?: number | null;
          updated_at?: string;
          updated_by?: string | null;
        };
        Update: {
          created_at?: string;
          customer_amount?: number | null;
          id?: string;
          key?: string;
          note?: string | null;
          organization_id?: string;
          provider_cost?: number | null;
          updated_at?: string;
          updated_by?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "organization_pricing_overrides_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      organizations: {
        Row: {
          account_status: Database["public"]["Enums"]["account_status"];
          activated_at: string | null;
          address: string | null;
          archived_at: string | null;
          assigned_admin_id: string | null;
          business_type: string | null;
          campaign_dispatch_enabled: boolean;
          outbound_concurrency: number | null;
          city: string | null;
          client_id: string;
          contact_email: string | null;
          contact_name: string | null;
          contact_phone: string | null;
          country: string | null;
          created_at: string;
          created_by_admin: string | null;
          crm_stage: string;
          currency: string;
          follow_up_at: string | null;
          gst_number: string | null;
          id: string;
          industry: string | null;
          internal_notes: string | null;
          last_contacted_at: string | null;
          lifecycle_status: Database["public"]["Enums"]["lifecycle_status"];
          locked_at: string | null;
          locked_by: string | null;
          locked_reason: string | null;
          name: string;
          next_billing_at: string | null;
          onboarding_completed: boolean;
          owner_id: string;
          pan_number: string | null;
          payment_override: boolean;
          payment_override_at: string | null;
          payment_override_by: string | null;
          payment_override_reason: string | null;
          pre_suspension_status: Database["public"]["Enums"]["lifecycle_status"] | null;
          provisioned_at: string | null;
          provisioning_attempted_at: string | null;
          provisioning_note: string | null;
          setup_paid_at: string | null;
          slug: string | null;
          tags: string[];
          timezone: string;
          updated_at: string;
          website: string | null;
        };
        Insert: {
          account_status?: Database["public"]["Enums"]["account_status"];
          activated_at?: string | null;
          address?: string | null;
          archived_at?: string | null;
          assigned_admin_id?: string | null;
          business_type?: string | null;
          campaign_dispatch_enabled?: boolean;
          outbound_concurrency?: number | null;
          city?: string | null;
          client_id?: string;
          contact_email?: string | null;
          contact_name?: string | null;
          contact_phone?: string | null;
          country?: string | null;
          created_at?: string;
          created_by_admin?: string | null;
          crm_stage?: string;
          currency?: string;
          follow_up_at?: string | null;
          gst_number?: string | null;
          id?: string;
          industry?: string | null;
          internal_notes?: string | null;
          last_contacted_at?: string | null;
          lifecycle_status?: Database["public"]["Enums"]["lifecycle_status"];
          locked_at?: string | null;
          locked_by?: string | null;
          locked_reason?: string | null;
          name: string;
          next_billing_at?: string | null;
          onboarding_completed?: boolean;
          owner_id: string;
          pan_number?: string | null;
          payment_override?: boolean;
          payment_override_at?: string | null;
          payment_override_by?: string | null;
          payment_override_reason?: string | null;
          pre_suspension_status?: Database["public"]["Enums"]["lifecycle_status"] | null;
          provisioned_at?: string | null;
          provisioning_attempted_at?: string | null;
          provisioning_note?: string | null;
          setup_paid_at?: string | null;
          slug?: string | null;
          tags?: string[];
          timezone?: string;
          updated_at?: string;
          website?: string | null;
        };
        Update: {
          account_status?: Database["public"]["Enums"]["account_status"];
          activated_at?: string | null;
          address?: string | null;
          archived_at?: string | null;
          assigned_admin_id?: string | null;
          business_type?: string | null;
          campaign_dispatch_enabled?: boolean;
          outbound_concurrency?: number | null;
          city?: string | null;
          client_id?: string;
          contact_email?: string | null;
          contact_name?: string | null;
          contact_phone?: string | null;
          country?: string | null;
          created_at?: string;
          created_by_admin?: string | null;
          crm_stage?: string;
          currency?: string;
          follow_up_at?: string | null;
          gst_number?: string | null;
          id?: string;
          industry?: string | null;
          internal_notes?: string | null;
          last_contacted_at?: string | null;
          lifecycle_status?: Database["public"]["Enums"]["lifecycle_status"];
          locked_at?: string | null;
          locked_by?: string | null;
          locked_reason?: string | null;
          name?: string;
          next_billing_at?: string | null;
          onboarding_completed?: boolean;
          owner_id?: string;
          pan_number?: string | null;
          payment_override?: boolean;
          payment_override_at?: string | null;
          payment_override_by?: string | null;
          payment_override_reason?: string | null;
          pre_suspension_status?: Database["public"]["Enums"]["lifecycle_status"] | null;
          provisioned_at?: string | null;
          provisioning_attempted_at?: string | null;
          provisioning_note?: string | null;
          setup_paid_at?: string | null;
          slug?: string | null;
          tags?: string[];
          timezone?: string;
          updated_at?: string;
          website?: string | null;
        };
        Relationships: [];
      };
      payment_orders: {
        Row: {
          amount: number;
          created_at: string;
          created_by: string | null;
          currency: string;
          id: string;
          notes: Json;
          organization_id: string;
          provider: string;
          provider_order_id: string | null;
          purpose: string;
          status: string;
          updated_at: string;
        };
        Insert: {
          amount: number;
          created_at?: string;
          created_by?: string | null;
          currency?: string;
          id?: string;
          notes?: Json;
          organization_id: string;
          provider?: string;
          provider_order_id?: string | null;
          purpose: string;
          status?: string;
          updated_at?: string;
        };
        Update: {
          amount?: number;
          created_at?: string;
          created_by?: string | null;
          currency?: string;
          id?: string;
          notes?: Json;
          organization_id?: string;
          provider?: string;
          provider_order_id?: string | null;
          purpose?: string;
          status?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "payment_orders_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      payments: {
        Row: {
          amount: number;
          captured_at: string | null;
          created_at: string;
          currency: string;
          id: string;
          method: string | null;
          order_id: string | null;
          organization_id: string;
          provider: string;
          provider_payment_id: string | null;
          provider_subscription_id: string | null;
          purpose: string;
          status: string;
        };
        Insert: {
          amount: number;
          captured_at?: string | null;
          created_at?: string;
          currency?: string;
          id?: string;
          method?: string | null;
          order_id?: string | null;
          organization_id: string;
          provider?: string;
          provider_payment_id?: string | null;
          provider_subscription_id?: string | null;
          purpose: string;
          status: string;
        };
        Update: {
          amount?: number;
          captured_at?: string | null;
          created_at?: string;
          currency?: string;
          id?: string;
          method?: string | null;
          order_id?: string | null;
          organization_id?: string;
          provider?: string;
          provider_payment_id?: string | null;
          provider_subscription_id?: string | null;
          purpose?: string;
          status?: string;
        };
        Relationships: [
          {
            foreignKeyName: "payments_order_id_fkey";
            columns: ["order_id"];
            isOneToOne: false;
            referencedRelation: "payment_orders";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "payments_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      phone_numbers: {
        Row: {
          agent_config_id: string | null;
          business_id: string | null;
          connection_id: string | null;
          country: string;
          created_at: string;
          display_number: string | null;
          e164: string;
          id: string;
          inbound_enabled: boolean;
          metadata: Json;
          monthly_price: number | null;
          organization_id: string | null;
          outbound_enabled: boolean;
          provider: string;
          provider_deployment_id: string | null;
          provider_number_id: string | null;
          provisioned_by: string | null;
          purchased_at: string | null;
          released_at: string | null;
          reserved_at: string | null;
          status: string;
          suspended_reason: string | null;
          admission_blocked_at: string | null;
          admission_blocked_reason: string | null;
          deployment_verified_at: string | null;
          sarvam_number_confirmed_at: string | null;
          sarvam_number_confirmed_by: string | null;
          verified_deployment_id: string | null;
          verified_sarvam_app_id: string | null;
          verified_sarvam_app_version: number | null;
          updated_at: string;
        };
        Insert: {
          agent_config_id?: string | null;
          business_id?: string | null;
          connection_id?: string | null;
          country?: string;
          created_at?: string;
          display_number?: string | null;
          e164: string;
          id?: string;
          inbound_enabled?: boolean;
          metadata?: Json;
          monthly_price?: number | null;
          organization_id?: string | null;
          outbound_enabled?: boolean;
          provider?: string;
          provider_deployment_id?: string | null;
          provider_number_id?: string | null;
          provisioned_by?: string | null;
          purchased_at?: string | null;
          released_at?: string | null;
          reserved_at?: string | null;
          status?: string;
          suspended_reason?: string | null;
          admission_blocked_at?: string | null;
          admission_blocked_reason?: string | null;
          deployment_verified_at?: string | null;
          sarvam_number_confirmed_at?: string | null;
          sarvam_number_confirmed_by?: string | null;
          verified_deployment_id?: string | null;
          verified_sarvam_app_id?: string | null;
          verified_sarvam_app_version?: number | null;
          updated_at?: string;
        };
        Update: {
          agent_config_id?: string | null;
          business_id?: string | null;
          connection_id?: string | null;
          country?: string;
          created_at?: string;
          display_number?: string | null;
          e164?: string;
          id?: string;
          inbound_enabled?: boolean;
          metadata?: Json;
          monthly_price?: number | null;
          organization_id?: string | null;
          outbound_enabled?: boolean;
          provider?: string;
          provider_deployment_id?: string | null;
          provider_number_id?: string | null;
          provisioned_by?: string | null;
          purchased_at?: string | null;
          released_at?: string | null;
          reserved_at?: string | null;
          status?: string;
          suspended_reason?: string | null;
          admission_blocked_at?: string | null;
          admission_blocked_reason?: string | null;
          deployment_verified_at?: string | null;
          sarvam_number_confirmed_at?: string | null;
          sarvam_number_confirmed_by?: string | null;
          verified_deployment_id?: string | null;
          verified_sarvam_app_id?: string | null;
          verified_sarvam_app_version?: number | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "phone_numbers_agent_config_id_fkey";
            columns: ["agent_config_id"];
            isOneToOne: false;
            referencedRelation: "agent_configs";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "phone_numbers_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "phone_numbers_connection_id_fkey";
            columns: ["connection_id"];
            isOneToOne: false;
            referencedRelation: "telephony_connections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "phone_numbers_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      platform_admins: {
        Row: {
          created_at: string;
          email: string | null;
          id: string;
          is_active: boolean;
          last_login_at: string | null;
          name: string | null;
          role: Database["public"]["Enums"]["platform_role"];
          updated_at: string;
          user_id: string;
        };
        Insert: {
          created_at?: string;
          email?: string | null;
          id?: string;
          is_active?: boolean;
          last_login_at?: string | null;
          name?: string | null;
          role?: Database["public"]["Enums"]["platform_role"];
          updated_at?: string;
          user_id: string;
        };
        Update: {
          created_at?: string;
          email?: string | null;
          id?: string;
          is_active?: boolean;
          last_login_at?: string | null;
          name?: string | null;
          role?: Database["public"]["Enums"]["platform_role"];
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [];
      };
      platform_settings: {
        Row: {
          description: string | null;
          is_public: boolean;
          key: string;
          updated_at: string;
          value: Json;
        };
        Insert: {
          description?: string | null;
          is_public?: boolean;
          key: string;
          updated_at?: string;
          value: Json;
        };
        Update: {
          description?: string | null;
          is_public?: boolean;
          key?: string;
          updated_at?: string;
          value?: Json;
        };
        Relationships: [];
      };
      pricing_rules: {
        Row: {
          created_at: string;
          currency: string;
          customer_amount: number;
          id: string;
          is_active: boolean;
          key: string;
          label: string;
          provider_cost: number;
          unit: string;
          updated_at: string;
        };
        Insert: {
          created_at?: string;
          currency?: string;
          customer_amount?: number;
          id?: string;
          is_active?: boolean;
          key: string;
          label: string;
          provider_cost?: number;
          unit?: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          currency?: string;
          customer_amount?: number;
          id?: string;
          is_active?: boolean;
          key?: string;
          label?: string;
          provider_cost?: number;
          unit?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      refunds: {
        Row: {
          amount: number;
          created_at: string;
          currency: string;
          id: string;
          organization_id: string;
          payment_id: string;
          processed_at: string | null;
          provider: string;
          provider_refund_id: string | null;
          reason: string | null;
          requested_by: string | null;
          requested_by_email: string | null;
          status: string;
          updated_at: string;
        };
        Insert: {
          amount: number;
          created_at?: string;
          currency?: string;
          id?: string;
          organization_id: string;
          payment_id: string;
          processed_at?: string | null;
          provider?: string;
          provider_refund_id?: string | null;
          reason?: string | null;
          requested_by?: string | null;
          requested_by_email?: string | null;
          status?: string;
          updated_at?: string;
        };
        Update: {
          amount?: number;
          created_at?: string;
          currency?: string;
          id?: string;
          organization_id?: string;
          payment_id?: string;
          processed_at?: string | null;
          provider?: string;
          provider_refund_id?: string | null;
          reason?: string | null;
          requested_by?: string | null;
          requested_by_email?: string | null;
          status?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "refunds_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "refunds_payment_id_fkey";
            columns: ["payment_id"];
            isOneToOne: false;
            referencedRelation: "payments";
            referencedColumns: ["id"];
          },
        ];
      };
      profiles: {
        Row: {
          avatar_url: string | null;
          country: string | null;
          created_at: string;
          email: string | null;
          full_name: string | null;
          id: string;
          notify_call_summaries: boolean;
          notify_email: boolean;
          phone: string | null;
          preferred_language: string | null;
          timezone: string;
          updated_at: string;
        };
        Insert: {
          avatar_url?: string | null;
          country?: string | null;
          created_at?: string;
          email?: string | null;
          full_name?: string | null;
          id: string;
          notify_call_summaries?: boolean;
          notify_email?: boolean;
          phone?: string | null;
          preferred_language?: string | null;
          timezone?: string;
          updated_at?: string;
        };
        Update: {
          avatar_url?: string | null;
          country?: string | null;
          created_at?: string;
          email?: string | null;
          full_name?: string | null;
          id?: string;
          notify_call_summaries?: boolean;
          notify_email?: boolean;
          phone?: string | null;
          preferred_language?: string | null;
          timezone?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      demo_requests: {
        Row: {
          admin_notes: string | null;
          business_name: string | null;
          converted: boolean;
          created_at: string;
          email: string;
          id: string;
          marketing_consent: boolean;
          message: string | null;
          name: string;
          organization_id: string | null;
          phone: string | null;
          status: string;
          updated_at: string;
        };
        Insert: {
          admin_notes?: string | null;
          business_name?: string | null;
          converted?: boolean;
          created_at?: string;
          email: string;
          id?: string;
          marketing_consent?: boolean;
          message?: string | null;
          name: string;
          organization_id?: string | null;
          phone?: string | null;
          status?: string;
          updated_at?: string;
        };
        Update: {
          admin_notes?: string | null;
          business_name?: string | null;
          converted?: boolean;
          created_at?: string;
          email?: string;
          id?: string;
          marketing_consent?: boolean;
          message?: string | null;
          name?: string;
          organization_id?: string | null;
          phone?: string | null;
          status?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "demo_requests_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      public_knowledge_base: {
        Row: {
          category: string | null;
          content: string;
          created_at: string;
          created_by: string | null;
          id: string;
          is_active: boolean;
          sort_order: number;
          title: string;
          updated_at: string;
        };
        Insert: {
          category?: string | null;
          content: string;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          is_active?: boolean;
          sort_order?: number;
          title: string;
          updated_at?: string;
        };
        Update: {
          category?: string | null;
          content?: string;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          is_active?: boolean;
          sort_order?: number;
          title?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      public_assistant_rate_limits: {
        Row: {
          client_key: string;
          request_count: number;
          updated_at: string;
          window_start: string;
        };
        Insert: {
          client_key: string;
          request_count?: number;
          updated_at?: string;
          window_start: string;
        };
        Update: {
          client_key?: string;
          request_count?: number;
          updated_at?: string;
          window_start?: string;
        };
        Relationships: [];
      };
      sarvam_agent_events: {
        Row: {
          created_at: string;
          detail: Json | null;
          id: string;
          integration_id: string;
          interaction_id: string | null;
          kind: string;
          organization_id: string;
          status: string;
        };
        Insert: {
          created_at?: string;
          detail?: Json | null;
          id?: string;
          integration_id: string;
          interaction_id?: string | null;
          kind: string;
          organization_id: string;
          status: string;
        };
        Update: {
          created_at?: string;
          detail?: Json | null;
          id?: string;
          integration_id?: string;
          interaction_id?: string | null;
          kind?: string;
          organization_id?: string;
          status?: string;
        };
        Relationships: [];
      };
      sarvam_agent_integrations: {
        Row: {
          agent_config_id: string;
          created_at: string;
          created_by: string | null;
          disabled_at: string | null;
          disabled_reason: string | null;
          expires_at: string | null;
          id: string;
          last_used_at: string | null;
          organization_id: string;
          rotated_at: string | null;
          status: string;
          token_hash: string;
          token_prefix: string;
          test_caller_numbers: string[];
          role: string;
          updated_at: string;
        };
        Insert: {
          agent_config_id: string;
          created_at?: string;
          created_by?: string | null;
          disabled_at?: string | null;
          disabled_reason?: string | null;
          expires_at?: string | null;
          id?: string;
          last_used_at?: string | null;
          organization_id: string;
          rotated_at?: string | null;
          status?: string;
          token_hash: string;
          token_prefix: string;
          test_caller_numbers?: string[];
          role?: string;
          updated_at?: string;
        };
        Update: {
          agent_config_id?: string;
          created_at?: string;
          created_by?: string | null;
          disabled_at?: string | null;
          disabled_reason?: string | null;
          expires_at?: string | null;
          id?: string;
          last_used_at?: string | null;
          organization_id?: string;
          rotated_at?: string | null;
          status?: string;
          token_hash?: string;
          token_prefix?: string;
          test_caller_numbers?: string[];
          role?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      operator_bridge_tokens: {
        Row: {
          agent_role: string | null;
          organization_id: string | null;
          run_id: string | null;
          created_at: string;
          created_by: string;
          expires_at: string;
          id: string;
          last_used_at: string | null;
          revoked_at: string | null;
          token_hash: string;
          token_prefix: string;
        };
        Insert: {
          agent_role?: string | null;
          organization_id?: string | null;
          run_id?: string | null;
          created_at?: string;
          created_by: string;
          expires_at: string;
          id?: string;
          last_used_at?: string | null;
          revoked_at?: string | null;
          token_hash: string;
          token_prefix: string;
        };
        Update: {
          agent_role?: string | null;
          organization_id?: string | null;
          run_id?: string | null;
          created_at?: string;
          created_by?: string;
          expires_at?: string;
          id?: string;
          last_used_at?: string | null;
          revoked_at?: string | null;
          token_hash?: string;
          token_prefix?: string;
        };
        Relationships: [];
      };
      provisioning_run_events: {
        Row: {
          created_at: string;
          detail: Json | null;
          event: string;
          id: string;
          organization_id: string;
          run_id: string;
          step: string | null;
        };
        Insert: {
          created_at?: string;
          detail?: Json | null;
          event: string;
          id?: string;
          organization_id: string;
          run_id: string;
          step?: string | null;
        };
        Update: {
          created_at?: string;
          detail?: Json | null;
          event?: string;
          id?: string;
          organization_id?: string;
          run_id?: string;
          step?: string | null;
        };
        Relationships: [];
      };
      provisioning_runs: {
        Row: {
          agent_config_fingerprint: string | null;
          attempts: number;
          created_at: string;
          created_by: string | null;
          current_step: string | null;
          deployment_verified_at: string | null;
          finished_at: string | null;
          generated_agent_config: Json | null;
          id: string;
          last_error: string | null;
          last_error_at: string | null;
          note: string | null;
          organization_id: string;
          phone_number_id: string | null;
          sarvam_deployment_id: string | null;
          source_payment_id: string | null;
          started_at: string | null;
          status: string;
          trigger: string;
          updated_at: string;
          verification: Json | null;
          step_states: Json;
          current_job_step: string | null;
          last_checkpoint: string | null;
          failure_code: string | null;
          retryable: boolean | null;
          next_attempt_at: string | null;
          max_attempts: number;
          diagnostics: Json | null;
          customer_message: string | null;
          idempotency_key: string | null;
          sarvam_agent_id: string | null;
        };
        Insert: {
          agent_config_fingerprint?: string | null;
          attempts?: number;
          created_at?: string;
          created_by?: string | null;
          current_step?: string | null;
          deployment_verified_at?: string | null;
          generated_agent_config?: Json | null;
          finished_at?: string | null;
          id?: string;
          last_error?: string | null;
          last_error_at?: string | null;
          note?: string | null;
          organization_id: string;
          phone_number_id?: string | null;
          sarvam_deployment_id?: string | null;
          source_payment_id?: string | null;
          started_at?: string | null;
          status?: string;
          trigger: string;
          updated_at?: string;
          verification?: Json | null;
          step_states?: Json;
          current_job_step?: string | null;
          last_checkpoint?: string | null;
          failure_code?: string | null;
          retryable?: boolean | null;
          next_attempt_at?: string | null;
          max_attempts?: number;
          diagnostics?: Json | null;
          customer_message?: string | null;
          idempotency_key?: string | null;
          sarvam_agent_id?: string | null;
        };
        Update: {
          agent_config_fingerprint?: string | null;
          attempts?: number;
          created_at?: string;
          created_by?: string | null;
          current_step?: string | null;
          deployment_verified_at?: string | null;
          generated_agent_config?: Json | null;
          finished_at?: string | null;
          id?: string;
          last_error?: string | null;
          last_error_at?: string | null;
          note?: string | null;
          organization_id?: string;
          phone_number_id?: string | null;
          sarvam_deployment_id?: string | null;
          source_payment_id?: string | null;
          started_at?: string | null;
          status?: string;
          trigger?: string;
          updated_at?: string;
          verification?: Json | null;
          step_states?: Json;
          current_job_step?: string | null;
          last_checkpoint?: string | null;
          failure_code?: string | null;
          retryable?: boolean | null;
          next_attempt_at?: string | null;
          max_attempts?: number;
          diagnostics?: Json | null;
          customer_message?: string | null;
          idempotency_key?: string | null;
          sarvam_agent_id?: string | null;
        };
        Relationships: [];
      };
      sarvam_applications: {
        Row: {
          created_at: string;
          created_by: string | null;
          employee_type: string;
          id: string;
          is_shared: boolean;
          name: string;
          notes: string | null;
          sarvam_app_id: string;
          sarvam_app_version: number;
          updated_at: string;
        };
        Insert: {
          created_at?: string;
          created_by?: string | null;
          employee_type: string;
          id?: string;
          is_shared?: boolean;
          name: string;
          notes?: string | null;
          sarvam_app_id: string;
          sarvam_app_version: number;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          created_by?: string | null;
          employee_type?: string;
          id?: string;
          is_shared?: boolean;
          name?: string;
          notes?: string | null;
          sarvam_app_id?: string;
          sarvam_app_version?: number;
          updated_at?: string;
        };
        Relationships: [];
      };
      services: {
        Row: {
          attributes: Json;
          business_id: string;
          category: string | null;
          created_at: string;
          currency: string;
          description: string | null;
          duration_minutes: number | null;
          id: string;
          is_active: boolean;
          name: string;
          notes: string | null;
          organization_id: string;
          price: number | null;
          sort_order: number;
          updated_at: string;
        };
        Insert: {
          attributes?: Json;
          business_id: string;
          category?: string | null;
          created_at?: string;
          currency?: string;
          description?: string | null;
          duration_minutes?: number | null;
          id?: string;
          is_active?: boolean;
          name: string;
          notes?: string | null;
          organization_id: string;
          price?: number | null;
          sort_order?: number;
          updated_at?: string;
        };
        Update: {
          attributes?: Json;
          business_id?: string;
          category?: string | null;
          created_at?: string;
          currency?: string;
          description?: string | null;
          duration_minutes?: number | null;
          id?: string;
          is_active?: boolean;
          name?: string;
          notes?: string | null;
          organization_id?: string;
          price?: number | null;
          sort_order?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "services_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "services_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      subscriptions: {
        Row: {
          created_at: string;
          current_period_end: string | null;
          id: string;
          organization_id: string;
          plan: string;
          provider: string | null;
          provider_subscription_id: string | null;
          status: Database["public"]["Enums"]["subscription_status"];
          trial_ends_at: string | null;
          updated_at: string;
        };
        Insert: {
          created_at?: string;
          current_period_end?: string | null;
          id?: string;
          organization_id: string;
          plan?: string;
          provider?: string | null;
          provider_subscription_id?: string | null;
          status?: Database["public"]["Enums"]["subscription_status"];
          trial_ends_at?: string | null;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          current_period_end?: string | null;
          id?: string;
          organization_id?: string;
          plan?: string;
          provider?: string | null;
          provider_subscription_id?: string | null;
          status?: Database["public"]["Enums"]["subscription_status"];
          trial_ends_at?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "subscriptions_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: true;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      telephony_connections: {
        Row: {
          created_at: string;
          id: string;
          label: string | null;
          last_checked_at: string | null;
          last_error: string | null;
          organization_id: string;
          provider: string;
          provider_connection_id: string | null;
          status: string;
          updated_at: string;
        };
        Insert: {
          created_at?: string;
          id?: string;
          label?: string | null;
          last_checked_at?: string | null;
          last_error?: string | null;
          organization_id: string;
          provider: string;
          provider_connection_id?: string | null;
          status?: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          id?: string;
          label?: string | null;
          last_checked_at?: string | null;
          last_error?: string | null;
          organization_id?: string;
          provider?: string;
          provider_connection_id?: string | null;
          status?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "telephony_connections_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      usage_records: {
        Row: {
          billable_cost: number;
          call_id: string | null;
          id: string;
          kind: string;
          occurred_at: string;
          organization_id: string;
          provider: string;
          provider_cost: number;
          quantity: number;
          unit: string;
        };
        Insert: {
          billable_cost?: number;
          call_id?: string | null;
          id?: string;
          kind: string;
          occurred_at?: string;
          organization_id: string;
          provider?: string;
          provider_cost?: number;
          quantity?: number;
          unit?: string;
        };
        Update: {
          billable_cost?: number;
          call_id?: string | null;
          id?: string;
          kind?: string;
          occurred_at?: string;
          organization_id?: string;
          provider?: string;
          provider_cost?: number;
          quantity?: number;
          unit?: string;
        };
        Relationships: [
          {
            foreignKeyName: "usage_records_call_id_fkey";
            columns: ["call_id"];
            isOneToOne: false;
            referencedRelation: "call_logs";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "usage_records_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      wallet_transactions: {
        Row: {
          amount: number;
          created_at: string;
          created_by: string | null;
          currency: string;
          description: string | null;
          id: string;
          idempotency_key: string | null;
          kind: string;
          organization_id: string;
          reference: string | null;
        };
        Insert: {
          amount: number;
          created_at?: string;
          created_by?: string | null;
          currency?: string;
          description?: string | null;
          id?: string;
          idempotency_key?: string | null;
          kind: string;
          organization_id: string;
          reference?: string | null;
        };
        Update: {
          amount?: number;
          created_at?: string;
          created_by?: string | null;
          currency?: string;
          description?: string | null;
          id?: string;
          idempotency_key?: string | null;
          kind?: string;
          organization_id?: string;
          reference?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "wallet_transactions_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      webhook_events: {
        Row: {
          attempts: number;
          claim_token: string | null;
          claimed_at: string | null;
          created_at: string;
          error: string | null;
          event_id: string;
          event_type: string | null;
          id: string;
          payload: Json;
          processed_at: string | null;
          provider: string;
        };
        Insert: {
          attempts?: number;
          claim_token?: string | null;
          claimed_at?: string | null;
          created_at?: string;
          error?: string | null;
          event_id: string;
          event_type?: string | null;
          id?: string;
          payload: Json;
          processed_at?: string | null;
          provider: string;
        };
        Update: {
          attempts?: number;
          claim_token?: string | null;
          claimed_at?: string | null;
          created_at?: string;
          error?: string | null;
          event_id?: string;
          event_type?: string | null;
          id?: string;
          payload?: Json;
          processed_at?: string | null;
          provider?: string;
        };
        Relationships: [];
      };
      whatsapp_audit_log: {
        Row: {
          action: string;
          actor_type: string;
          actor_user_id: string | null;
          business_id: string | null;
          created_at: string;
          details: Json;
          id: string;
          organization_id: string;
          subject_id: string | null;
          subject_type: string;
        };
        Insert: {
          action: string;
          actor_type: string;
          actor_user_id?: string | null;
          business_id?: string | null;
          created_at?: string;
          details?: Json;
          id?: string;
          organization_id: string;
          subject_id?: string | null;
          subject_type: string;
        };
        Update: {
          action?: string;
          actor_type?: string;
          actor_user_id?: string | null;
          business_id?: string | null;
          created_at?: string;
          details?: Json;
          id?: string;
          organization_id?: string;
          subject_id?: string | null;
          subject_type?: string;
        };
        Relationships: [];
      };
      whatsapp_campaign_recipients: {
        Row: {
          attempts: number;
          campaign_id: string;
          contact_id: string | null;
          created_at: string;
          error: string | null;
          id: string;
          locked_at: string | null;
          next_attempt_at: string;
          organization_id: string;
          sent_at: string | null;
          skip_reason: string | null;
          status: string;
          updated_at: string;
          wa_id: string;
          whatsapp_message_id: string | null;
        };
        Insert: {
          attempts?: number;
          campaign_id: string;
          contact_id?: string | null;
          created_at?: string;
          error?: string | null;
          id?: string;
          locked_at?: string | null;
          next_attempt_at?: string;
          organization_id: string;
          sent_at?: string | null;
          skip_reason?: string | null;
          status?: string;
          updated_at?: string;
          wa_id: string;
          whatsapp_message_id?: string | null;
        };
        Update: {
          attempts?: number;
          campaign_id?: string;
          contact_id?: string | null;
          created_at?: string;
          error?: string | null;
          id?: string;
          locked_at?: string | null;
          next_attempt_at?: string;
          organization_id?: string;
          sent_at?: string | null;
          skip_reason?: string | null;
          status?: string;
          updated_at?: string;
          wa_id?: string;
          whatsapp_message_id?: string | null;
        };
        Relationships: [];
      };
      whatsapp_campaigns: {
        Row: {
          audience: Json;
          business_id: string;
          completed_at: string | null;
          created_at: string;
          created_by: string | null;
          id: string;
          launched_at: string | null;
          max_per_minute: number;
          name: string;
          organization_id: string;
          paused_reason: string | null;
          schedule: Json;
          scheduled_at: string | null;
          status: string;
          template_id: string;
          template_params: Json;
          updated_at: string;
          whatsapp_connection_id: string;
        };
        Insert: {
          audience?: Json;
          business_id: string;
          completed_at?: string | null;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          launched_at?: string | null;
          max_per_minute?: number;
          name: string;
          organization_id: string;
          paused_reason?: string | null;
          schedule?: Json;
          scheduled_at?: string | null;
          status?: string;
          template_id: string;
          template_params?: Json;
          updated_at?: string;
          whatsapp_connection_id: string;
        };
        Update: {
          audience?: Json;
          business_id?: string;
          completed_at?: string | null;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          launched_at?: string | null;
          max_per_minute?: number;
          name?: string;
          organization_id?: string;
          paused_reason?: string | null;
          schedule?: Json;
          scheduled_at?: string | null;
          status?: string;
          template_id?: string;
          template_params?: Json;
          updated_at?: string;
          whatsapp_connection_id?: string;
        };
        Relationships: [];
      };
      whatsapp_connections: {
        Row: {
          access_token_ciphertext: string | null;
          agent_config_id: string | null;
          business_id: string | null;
          business_name: string | null;
          created_at: string;
          disconnected_at: string | null;
          display_phone_number: string | null;
          id: string;
          last_connected_at: string | null;
          last_error: string | null;
          metadata: Json;
          notifications_enabled: boolean;
          notifications_enabled_at: string | null;
          notifications_enabled_by: string | null;
          number_onboarding_mode: string | null;
          organization_id: string;
          phone_number_id: string;
          provider: string;
          status: string;
          transactional_consent_basis: string | null;
          two_step_pin_ciphertext: string | null;
          updated_at: string;
          verified_name: string | null;
          vobiz_channel_id: string | null;
          vobiz_number_order_id: string | null;
          waba_id: string;
          webhook_subscribed: boolean;
        };
        Insert: {
          access_token_ciphertext?: string | null;
          agent_config_id?: string | null;
          business_id?: string | null;
          business_name?: string | null;
          created_at?: string;
          disconnected_at?: string | null;
          display_phone_number?: string | null;
          id?: string;
          last_connected_at?: string | null;
          last_error?: string | null;
          metadata?: Json;
          notifications_enabled?: boolean;
          notifications_enabled_at?: string | null;
          notifications_enabled_by?: string | null;
          number_onboarding_mode?: string | null;
          organization_id: string;
          phone_number_id: string;
          provider?: string;
          status?: string;
          transactional_consent_basis?: string | null;
          two_step_pin_ciphertext?: string | null;
          updated_at?: string;
          verified_name?: string | null;
          vobiz_channel_id?: string | null;
          vobiz_number_order_id?: string | null;
          waba_id: string;
          webhook_subscribed?: boolean;
        };
        Update: {
          access_token_ciphertext?: string | null;
          agent_config_id?: string | null;
          business_id?: string | null;
          business_name?: string | null;
          created_at?: string;
          disconnected_at?: string | null;
          display_phone_number?: string | null;
          id?: string;
          last_connected_at?: string | null;
          last_error?: string | null;
          metadata?: Json;
          notifications_enabled?: boolean;
          notifications_enabled_at?: string | null;
          notifications_enabled_by?: string | null;
          number_onboarding_mode?: string | null;
          organization_id?: string;
          phone_number_id?: string;
          provider?: string;
          status?: string;
          transactional_consent_basis?: string | null;
          two_step_pin_ciphertext?: string | null;
          updated_at?: string;
          verified_name?: string | null;
          vobiz_channel_id?: string | null;
          vobiz_number_order_id?: string | null;
          waba_id?: string;
          webhook_subscribed?: boolean;
        };
        Relationships: [
          {
            foreignKeyName: "whatsapp_connections_agent_config_id_fkey";
            columns: ["agent_config_id"];
            isOneToOne: false;
            referencedRelation: "agent_configs";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "whatsapp_connections_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "whatsapp_connections_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      whatsapp_consent_events: {
        Row: {
          action: string;
          actor_user_id: string | null;
          business_id: string;
          contact_id: string | null;
          created_at: string;
          evidence: string | null;
          id: string;
          organization_id: string;
          scope: string;
          source: string;
          wa_id: string;
        };
        Insert: {
          action: string;
          actor_user_id?: string | null;
          business_id: string;
          contact_id?: string | null;
          created_at?: string;
          evidence?: string | null;
          id?: string;
          organization_id: string;
          scope: string;
          source: string;
          wa_id: string;
        };
        Update: {
          action?: string;
          actor_user_id?: string | null;
          business_id?: string;
          contact_id?: string | null;
          created_at?: string;
          evidence?: string | null;
          id?: string;
          organization_id?: string;
          scope?: string;
          source?: string;
          wa_id?: string;
        };
        Relationships: [];
      };
      whatsapp_conversations: {
        Row: {
          ai_enabled: boolean;
          contact_id: string | null;
          created_at: string;
          customer_display_name: string | null;
          handoff_requested_at: string | null;
          id: string;
          last_inbound_at: string | null;
          last_message_at: string | null;
          last_message_preview: string | null;
          organization_id: string;
          status: string;
          unread_count: number;
          updated_at: string;
          wa_id: string;
          whatsapp_connection_id: string;
        };
        Insert: {
          ai_enabled?: boolean;
          contact_id?: string | null;
          created_at?: string;
          customer_display_name?: string | null;
          handoff_requested_at?: string | null;
          id?: string;
          last_inbound_at?: string | null;
          last_message_at?: string | null;
          last_message_preview?: string | null;
          organization_id: string;
          status?: string;
          unread_count?: number;
          updated_at?: string;
          wa_id: string;
          whatsapp_connection_id: string;
        };
        Update: {
          ai_enabled?: boolean;
          contact_id?: string | null;
          created_at?: string;
          customer_display_name?: string | null;
          handoff_requested_at?: string | null;
          id?: string;
          last_inbound_at?: string | null;
          last_message_at?: string | null;
          last_message_preview?: string | null;
          organization_id?: string;
          status?: string;
          unread_count?: number;
          updated_at?: string;
          wa_id?: string;
          whatsapp_connection_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "whatsapp_conversations_contact_id_fkey";
            columns: ["contact_id"];
            isOneToOne: false;
            referencedRelation: "contacts";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "whatsapp_conversations_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "whatsapp_conversations_whatsapp_connection_id_fkey";
            columns: ["whatsapp_connection_id"];
            isOneToOne: false;
            referencedRelation: "whatsapp_connections";
            referencedColumns: ["id"];
          },
        ];
      };
      whatsapp_messages: {
        Row: {
          attempts: number;
          contact_id: string | null;
          content: string | null;
          conversation_id: string;
          created_at: string;
          direction: string;
          error_message: string | null;
          id: string;
          message_type: string;
          metadata: Json;
          occurred_at: string;
          organization_id: string;
          reply_to_message_id: string | null;
          status: string;
          wa_message_id: string | null;
          whatsapp_connection_id: string;
        };
        Insert: {
          attempts?: number;
          contact_id?: string | null;
          content?: string | null;
          conversation_id: string;
          created_at?: string;
          direction: string;
          error_message?: string | null;
          id?: string;
          message_type?: string;
          metadata?: Json;
          occurred_at?: string;
          organization_id: string;
          reply_to_message_id?: string | null;
          status?: string;
          wa_message_id?: string | null;
          whatsapp_connection_id: string;
        };
        Update: {
          attempts?: number;
          contact_id?: string | null;
          content?: string | null;
          conversation_id?: string;
          created_at?: string;
          direction?: string;
          error_message?: string | null;
          id?: string;
          message_type?: string;
          metadata?: Json;
          occurred_at?: string;
          organization_id?: string;
          reply_to_message_id?: string | null;
          status?: string;
          wa_message_id?: string | null;
          whatsapp_connection_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "whatsapp_messages_contact_id_fkey";
            columns: ["contact_id"];
            isOneToOne: false;
            referencedRelation: "contacts";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "whatsapp_messages_conversation_id_fkey";
            columns: ["conversation_id"];
            isOneToOne: false;
            referencedRelation: "whatsapp_conversations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "whatsapp_messages_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "whatsapp_messages_whatsapp_connection_id_fkey";
            columns: ["whatsapp_connection_id"];
            isOneToOne: false;
            referencedRelation: "whatsapp_connections";
            referencedColumns: ["id"];
          },
        ];
      };
      oauth_states: {
        Row: {
          business_id: string | null;
          consumed_at: string | null;
          created_at: string;
          expires_at: string;
          id: string;
          organization_id: string;
          provider: string;
          redirect_to: string | null;
          state: string;
          user_id: string;
        };
        Insert: {
          business_id?: string | null;
          consumed_at?: string | null;
          created_at?: string;
          expires_at: string;
          id?: string;
          organization_id: string;
          provider: string;
          redirect_to?: string | null;
          state: string;
          user_id: string;
        };
        Update: {
          business_id?: string | null;
          consumed_at?: string | null;
          created_at?: string;
          expires_at?: string;
          id?: string;
          organization_id?: string;
          provider?: string;
          redirect_to?: string | null;
          state?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "oauth_states_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "oauth_states_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      google_calendar_connections: {
        Row: {
          business_id: string;
          calendar_id: string | null;
          calendar_name: string | null;
          channel_expiration: string | null;
          channel_id: string | null;
          channel_resource_id: string | null;
          channel_token: string | null;
          created_at: string;
          encrypted_credentials: string | null;
          google_account_id: string | null;
          google_email: string | null;
          id: string;
          last_connected_at: string | null;
          last_error: string | null;
          last_sync_at: string | null;
          metadata: Json;
          organization_id: string;
          provider: string;
          scopes: string[];
          status: string;
          sync_token: string | null;
          token_expires_at: string | null;
          updated_at: string;
        };
        Insert: {
          business_id: string;
          calendar_id?: string | null;
          calendar_name?: string | null;
          channel_expiration?: string | null;
          channel_id?: string | null;
          channel_resource_id?: string | null;
          channel_token?: string | null;
          created_at?: string;
          encrypted_credentials?: string | null;
          google_account_id?: string | null;
          google_email?: string | null;
          id?: string;
          last_connected_at?: string | null;
          last_error?: string | null;
          last_sync_at?: string | null;
          metadata?: Json;
          organization_id: string;
          provider?: string;
          scopes?: string[];
          status?: string;
          sync_token?: string | null;
          token_expires_at?: string | null;
          updated_at?: string;
        };
        Update: {
          business_id?: string;
          calendar_id?: string | null;
          calendar_name?: string | null;
          channel_expiration?: string | null;
          channel_id?: string | null;
          channel_resource_id?: string | null;
          channel_token?: string | null;
          created_at?: string;
          encrypted_credentials?: string | null;
          google_account_id?: string | null;
          google_email?: string | null;
          id?: string;
          last_connected_at?: string | null;
          last_error?: string | null;
          last_sync_at?: string | null;
          metadata?: Json;
          organization_id?: string;
          provider?: string;
          scopes?: string[];
          status?: string;
          sync_token?: string | null;
          token_expires_at?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "google_calendar_connections_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "google_calendar_connections_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      bookings: {
        Row: {
          agent_config_id: string | null;
          business_id: string;
          calendar_connection_id: string | null;
          call_id: string | null;
          contact_id: string | null;
          created_at: string;
          customer_email: string | null;
          customer_name: string | null;
          customer_phone: string | null;
          end_at: string;
          google_event_id: string | null;
          hold_expires_at: string | null;
          id: string;
          idempotency_key: string | null;
          metadata: Json;
          notes: string | null;
          organization_id: string;
          service_id: string | null;
          source: string;
          start_at: string;
          status: string;
          timezone: string;
          updated_at: string;
        };
        Insert: {
          agent_config_id?: string | null;
          business_id: string;
          calendar_connection_id?: string | null;
          call_id?: string | null;
          contact_id?: string | null;
          created_at?: string;
          customer_email?: string | null;
          customer_name?: string | null;
          customer_phone?: string | null;
          end_at: string;
          google_event_id?: string | null;
          hold_expires_at?: string | null;
          id?: string;
          idempotency_key?: string | null;
          metadata?: Json;
          notes?: string | null;
          organization_id: string;
          service_id?: string | null;
          source?: string;
          start_at: string;
          status?: string;
          timezone: string;
          updated_at?: string;
        };
        Update: {
          agent_config_id?: string | null;
          business_id?: string;
          calendar_connection_id?: string | null;
          call_id?: string | null;
          contact_id?: string | null;
          created_at?: string;
          customer_email?: string | null;
          customer_name?: string | null;
          customer_phone?: string | null;
          end_at?: string;
          google_event_id?: string | null;
          hold_expires_at?: string | null;
          id?: string;
          idempotency_key?: string | null;
          metadata?: Json;
          notes?: string | null;
          organization_id?: string;
          service_id?: string | null;
          source?: string;
          start_at?: string;
          status?: string;
          timezone?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "bookings_agent_config_id_fkey";
            columns: ["agent_config_id"];
            isOneToOne: false;
            referencedRelation: "agent_configs";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "bookings_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "bookings_calendar_connection_id_fkey";
            columns: ["calendar_connection_id"];
            isOneToOne: false;
            referencedRelation: "google_calendar_connections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "bookings_contact_id_fkey";
            columns: ["contact_id"];
            isOneToOne: false;
            referencedRelation: "contacts";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "bookings_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "bookings_service_id_fkey";
            columns: ["service_id"];
            isOneToOne: false;
            referencedRelation: "services";
            referencedColumns: ["id"];
          },
        ];
      };
      business_hour_overrides: {
        Row: {
          business_id: string;
          created_at: string;
          created_by: string | null;
          id: string;
          intervals: Json;
          is_full_day_closure: boolean;
          organization_id: string;
          override_date: string;
          reason: string | null;
          updated_at: string;
        };
        Insert: {
          business_id: string;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          intervals?: Json;
          is_full_day_closure?: boolean;
          organization_id: string;
          override_date: string;
          reason?: string | null;
          updated_at?: string;
        };
        Update: {
          business_id?: string;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          intervals?: Json;
          is_full_day_closure?: boolean;
          organization_id?: string;
          override_date?: string;
          reason?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "business_hour_overrides_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "business_hour_overrides_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      external_calendar_events: {
        Row: {
          business_id: string;
          calendar_connection_id: string;
          created_at: string;
          end_at: string | null;
          google_event_id: string;
          id: string;
          is_all_day: boolean;
          is_clickai_managed: boolean;
          last_synced_at: string;
          linked_booking_id: string | null;
          organization_id: string;
          raw_updated_at: string | null;
          start_at: string | null;
          status: string;
        };
        Insert: {
          business_id: string;
          calendar_connection_id: string;
          created_at?: string;
          end_at?: string | null;
          google_event_id: string;
          id?: string;
          is_all_day?: boolean;
          is_clickai_managed?: boolean;
          last_synced_at?: string;
          linked_booking_id?: string | null;
          organization_id: string;
          raw_updated_at?: string | null;
          start_at?: string | null;
          status?: string;
        };
        Update: {
          business_id?: string;
          calendar_connection_id?: string;
          created_at?: string;
          end_at?: string | null;
          google_event_id?: string;
          id?: string;
          is_all_day?: boolean;
          is_clickai_managed?: boolean;
          last_synced_at?: string;
          linked_booking_id?: string | null;
          organization_id?: string;
          raw_updated_at?: string | null;
          start_at?: string | null;
          status?: string;
        };
        Relationships: [
          {
            foreignKeyName: "external_calendar_events_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "external_calendar_events_calendar_connection_id_fkey";
            columns: ["calendar_connection_id"];
            isOneToOne: false;
            referencedRelation: "google_calendar_connections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "external_calendar_events_linked_booking_id_fkey";
            columns: ["linked_booking_id"];
            isOneToOne: false;
            referencedRelation: "bookings";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "external_calendar_events_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      calendar_sync_conflicts: {
        Row: {
          booking_id: string | null;
          business_id: string;
          calendar_connection_id: string;
          conflict_type: string;
          created_at: string;
          details: Json;
          google_event_id: string | null;
          id: string;
          organization_id: string;
          resolution_notes: string | null;
          resolved_at: string | null;
          resolved_by: string | null;
          status: string;
          updated_at: string;
        };
        Insert: {
          booking_id?: string | null;
          business_id: string;
          calendar_connection_id: string;
          conflict_type: string;
          created_at?: string;
          details?: Json;
          google_event_id?: string | null;
          id?: string;
          organization_id: string;
          resolution_notes?: string | null;
          resolved_at?: string | null;
          resolved_by?: string | null;
          status?: string;
          updated_at?: string;
        };
        Update: {
          booking_id?: string | null;
          business_id?: string;
          calendar_connection_id?: string;
          conflict_type?: string;
          created_at?: string;
          details?: Json;
          google_event_id?: string | null;
          id?: string;
          organization_id?: string;
          resolution_notes?: string | null;
          resolved_at?: string | null;
          resolved_by?: string | null;
          status?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "calendar_sync_conflicts_booking_id_fkey";
            columns: ["booking_id"];
            isOneToOne: false;
            referencedRelation: "bookings";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "calendar_sync_conflicts_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "calendar_sync_conflicts_calendar_connection_id_fkey";
            columns: ["calendar_connection_id"];
            isOneToOne: false;
            referencedRelation: "google_calendar_connections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "calendar_sync_conflicts_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      payment_domain_events: {
        Row: {
          booking_id: string;
          business_id: string;
          calendar_dispatched_at: string | null;
          calendar_error: string | null;
          created_at: string;
          event_type: string;
          id: string;
          organization_id: string;
          payload: Json;
          payment_request_id: string;
          voice_dispatched_at: string | null;
          voice_error: string | null;
          whatsapp_dispatched_at: string | null;
          whatsapp_error: string | null;
        };
        Insert: {
          booking_id: string;
          business_id: string;
          calendar_dispatched_at?: string | null;
          calendar_error?: string | null;
          created_at?: string;
          event_type: string;
          id?: string;
          organization_id: string;
          payload?: Json;
          payment_request_id: string;
          voice_dispatched_at?: string | null;
          voice_error?: string | null;
          whatsapp_dispatched_at?: string | null;
          whatsapp_error?: string | null;
        };
        Update: {
          booking_id?: string;
          business_id?: string;
          calendar_dispatched_at?: string | null;
          calendar_error?: string | null;
          created_at?: string;
          event_type?: string;
          id?: string;
          organization_id?: string;
          payload?: Json;
          payment_request_id?: string;
          voice_dispatched_at?: string | null;
          voice_error?: string | null;
          whatsapp_dispatched_at?: string | null;
          whatsapp_error?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "payment_domain_events_booking_id_fkey";
            columns: ["booking_id"];
            isOneToOne: false;
            referencedRelation: "bookings";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "payment_domain_events_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "payment_domain_events_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "payment_domain_events_payment_request_id_fkey";
            columns: ["payment_request_id"];
            isOneToOne: false;
            referencedRelation: "payment_requests";
            referencedColumns: ["id"];
          },
        ];
      };
      payment_requests: {
        Row: {
          amount_minor_units: number;
          booking_id: string | null;
          business_id: string;
          captured_at: string | null;
          created_at: string;
          created_by: string | null;
          currency: string;
          customer_contact: string | null;
          customer_name: string | null;
          description: string | null;
          expires_at: string | null;
          id: string;
          idempotency_key: string;
          last_error: string | null;
          metadata: Json;
          mode: string;
          organization_id: string;
          payment_link_url: string | null;
          provider: string;
          provider_order_id: string | null;
          provider_payment_id: string | null;
          provider_payment_link_id: string | null;
          razorpay_connection_id: string;
          source: string;
          status: string;
          updated_at: string;
        };
        Insert: {
          amount_minor_units: number;
          booking_id?: string | null;
          business_id: string;
          captured_at?: string | null;
          created_at?: string;
          created_by?: string | null;
          currency?: string;
          customer_contact?: string | null;
          customer_name?: string | null;
          description?: string | null;
          expires_at?: string | null;
          id?: string;
          idempotency_key: string;
          last_error?: string | null;
          metadata?: Json;
          mode: string;
          organization_id: string;
          payment_link_url?: string | null;
          provider?: string;
          provider_order_id?: string | null;
          provider_payment_id?: string | null;
          provider_payment_link_id?: string | null;
          razorpay_connection_id: string;
          source?: string;
          status?: string;
          updated_at?: string;
        };
        Update: {
          amount_minor_units?: number;
          booking_id?: string | null;
          business_id?: string;
          captured_at?: string | null;
          created_at?: string;
          created_by?: string | null;
          currency?: string;
          customer_contact?: string | null;
          customer_name?: string | null;
          description?: string | null;
          expires_at?: string | null;
          id?: string;
          idempotency_key?: string;
          last_error?: string | null;
          metadata?: Json;
          mode?: string;
          organization_id?: string;
          payment_link_url?: string | null;
          provider?: string;
          provider_order_id?: string | null;
          provider_payment_id?: string | null;
          provider_payment_link_id?: string | null;
          razorpay_connection_id?: string;
          source?: string;
          status?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "payment_requests_booking_id_fkey";
            columns: ["booking_id"];
            isOneToOne: false;
            referencedRelation: "bookings";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "payment_requests_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "payment_requests_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "payment_requests_razorpay_connection_id_fkey";
            columns: ["razorpay_connection_id"];
            isOneToOne: false;
            referencedRelation: "razorpay_connections";
            referencedColumns: ["id"];
          },
        ];
      };
      payment_webhook_events: {
        Row: {
          attempts: number;
          claimed_at: string | null;
          created_at: string;
          error: string | null;
          event_id: string;
          event_type: string | null;
          id: string;
          payload: Json;
          payment_request_id: string | null;
          processed_at: string | null;
          provider: string;
        };
        Insert: {
          attempts?: number;
          claimed_at?: string | null;
          created_at?: string;
          error?: string | null;
          event_id: string;
          event_type?: string | null;
          id?: string;
          payload: Json;
          payment_request_id?: string | null;
          processed_at?: string | null;
          provider: string;
        };
        Update: {
          attempts?: number;
          claimed_at?: string | null;
          created_at?: string;
          error?: string | null;
          event_id?: string;
          event_type?: string | null;
          id?: string;
          payload?: Json;
          payment_request_id?: string | null;
          processed_at?: string | null;
          provider?: string;
        };
        Relationships: [
          {
            foreignKeyName: "payment_webhook_events_payment_request_id_fkey";
            columns: ["payment_request_id"];
            isOneToOne: false;
            referencedRelation: "payment_requests";
            referencedColumns: ["id"];
          },
        ];
      };
      razorpay_connections: {
        Row: {
          auth_type: string;
          business_id: string;
          business_name: string | null;
          connected_at: string | null;
          connection_status: string;
          created_at: string;
          disconnected_at: string | null;
          display_name: string | null;
          email: string | null;
          encrypted_credentials: string | null;
          encrypted_webhook_secret: string | null;
          id: string;
          key_id: string | null;
          last_error: string | null;
          last_verified_at: string | null;
          merchant_status: string | null;
          metadata: Json;
          mode: string;
          organization_id: string;
          phone: string | null;
          provider: string;
          razorpay_account_id: string | null;
          scopes: string[];
          token_expires_at: string | null;
          updated_at: string;
          use_for_agents: boolean;
        };
        Insert: {
          auth_type: string;
          business_id: string;
          business_name?: string | null;
          connected_at?: string | null;
          connection_status?: string;
          created_at?: string;
          disconnected_at?: string | null;
          display_name?: string | null;
          email?: string | null;
          encrypted_credentials?: string | null;
          encrypted_webhook_secret?: string | null;
          id?: string;
          key_id?: string | null;
          last_error?: string | null;
          last_verified_at?: string | null;
          merchant_status?: string | null;
          metadata?: Json;
          mode: string;
          organization_id: string;
          phone?: string | null;
          provider?: string;
          razorpay_account_id?: string | null;
          scopes?: string[];
          token_expires_at?: string | null;
          updated_at?: string;
          use_for_agents?: boolean;
        };
        Update: {
          auth_type?: string;
          business_id?: string;
          business_name?: string | null;
          connected_at?: string | null;
          connection_status?: string;
          created_at?: string;
          disconnected_at?: string | null;
          display_name?: string | null;
          email?: string | null;
          encrypted_credentials?: string | null;
          encrypted_webhook_secret?: string | null;
          id?: string;
          key_id?: string | null;
          last_error?: string | null;
          last_verified_at?: string | null;
          merchant_status?: string | null;
          metadata?: Json;
          mode?: string;
          organization_id?: string;
          phone?: string | null;
          provider?: string;
          razorpay_account_id?: string | null;
          scopes?: string[];
          token_expires_at?: string | null;
          updated_at?: string;
          use_for_agents?: boolean;
        };
        Relationships: [
          {
            foreignKeyName: "razorpay_connections_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "razorpay_connections_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      instagram_connections: {
        Row: {
          access_token_ciphertext: string | null;
          agent_config_id: string | null;
          business_id: string | null;
          created_at: string;
          disconnected_at: string | null;
          display_name: string | null;
          facebook_page_id: string;
          id: string;
          instagram_business_account_id: string;
          last_connected_at: string | null;
          last_error: string | null;
          metadata: Json;
          organization_id: string;
          profile_picture_url: string | null;
          status: string;
          updated_at: string;
          username: string | null;
          webhook_subscribed: boolean;
        };
        Insert: {
          access_token_ciphertext?: string | null;
          agent_config_id?: string | null;
          business_id?: string | null;
          created_at?: string;
          disconnected_at?: string | null;
          display_name?: string | null;
          facebook_page_id: string;
          id?: string;
          instagram_business_account_id: string;
          last_connected_at?: string | null;
          last_error?: string | null;
          metadata?: Json;
          organization_id: string;
          profile_picture_url?: string | null;
          status?: string;
          updated_at?: string;
          username?: string | null;
          webhook_subscribed?: boolean;
        };
        Update: {
          access_token_ciphertext?: string | null;
          agent_config_id?: string | null;
          business_id?: string | null;
          created_at?: string;
          disconnected_at?: string | null;
          display_name?: string | null;
          facebook_page_id?: string;
          id?: string;
          instagram_business_account_id?: string;
          last_connected_at?: string | null;
          last_error?: string | null;
          metadata?: Json;
          organization_id?: string;
          profile_picture_url?: string | null;
          status?: string;
          updated_at?: string;
          username?: string | null;
          webhook_subscribed?: boolean;
        };
        Relationships: [
          {
            foreignKeyName: "instagram_connections_agent_config_id_fkey";
            columns: ["agent_config_id"];
            isOneToOne: false;
            referencedRelation: "agent_configs";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "instagram_connections_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "instagram_connections_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      instagram_conversations: {
        Row: {
          contact_id: string | null;
          created_at: string;
          customer_display_name: string | null;
          customer_username: string | null;
          id: string;
          ig_scoped_id: string;
          instagram_connection_id: string;
          last_message_at: string | null;
          last_message_preview: string | null;
          organization_id: string;
          status: string;
          unread_count: number;
          updated_at: string;
        };
        Insert: {
          contact_id?: string | null;
          created_at?: string;
          customer_display_name?: string | null;
          customer_username?: string | null;
          id?: string;
          ig_scoped_id: string;
          instagram_connection_id: string;
          last_message_at?: string | null;
          last_message_preview?: string | null;
          organization_id: string;
          status?: string;
          unread_count?: number;
          updated_at?: string;
        };
        Update: {
          contact_id?: string | null;
          created_at?: string;
          customer_display_name?: string | null;
          customer_username?: string | null;
          id?: string;
          ig_scoped_id?: string;
          instagram_connection_id?: string;
          last_message_at?: string | null;
          last_message_preview?: string | null;
          organization_id?: string;
          status?: string;
          unread_count?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "instagram_conversations_contact_id_fkey";
            columns: ["contact_id"];
            isOneToOne: false;
            referencedRelation: "contacts";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "instagram_conversations_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "instagram_conversations_instagram_connection_id_fkey";
            columns: ["instagram_connection_id"];
            isOneToOne: false;
            referencedRelation: "instagram_connections";
            referencedColumns: ["id"];
          },
        ];
      };
      instagram_messages: {
        Row: {
          contact_id: string | null;
          content: string | null;
          conversation_id: string;
          created_at: string;
          direction: string;
          error_message: string | null;
          id: string;
          ig_message_id: string | null;
          instagram_connection_id: string;
          is_echo: boolean;
          message_type: string;
          metadata: Json;
          occurred_at: string;
          organization_id: string;
          status: string;
        };
        Insert: {
          contact_id?: string | null;
          content?: string | null;
          conversation_id: string;
          created_at?: string;
          direction: string;
          error_message?: string | null;
          id?: string;
          ig_message_id?: string | null;
          instagram_connection_id: string;
          is_echo?: boolean;
          message_type?: string;
          metadata?: Json;
          occurred_at?: string;
          organization_id: string;
          status?: string;
        };
        Update: {
          contact_id?: string | null;
          content?: string | null;
          conversation_id?: string;
          created_at?: string;
          direction?: string;
          error_message?: string | null;
          id?: string;
          ig_message_id?: string | null;
          instagram_connection_id?: string;
          is_echo?: boolean;
          message_type?: string;
          metadata?: Json;
          occurred_at?: string;
          organization_id?: string;
          status?: string;
        };
        Relationships: [
          {
            foreignKeyName: "instagram_messages_contact_id_fkey";
            columns: ["contact_id"];
            isOneToOne: false;
            referencedRelation: "contacts";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "instagram_messages_conversation_id_fkey";
            columns: ["conversation_id"];
            isOneToOne: false;
            referencedRelation: "instagram_conversations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "instagram_messages_instagram_connection_id_fkey";
            columns: ["instagram_connection_id"];
            isOneToOne: false;
            referencedRelation: "instagram_connections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "instagram_messages_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      instagram_automation_rules: {
        Row: {
          action_config: Json;
          action_type: string;
          business_id: string | null;
          created_at: string;
          enabled: boolean;
          id: string;
          instagram_connection_id: string;
          name: string;
          organization_id: string;
          trigger_config: Json;
          trigger_type: string;
          updated_at: string;
        };
        Insert: {
          action_config?: Json;
          action_type: string;
          business_id?: string | null;
          created_at?: string;
          enabled?: boolean;
          id?: string;
          instagram_connection_id: string;
          name?: string;
          organization_id: string;
          trigger_config?: Json;
          trigger_type: string;
          updated_at?: string;
        };
        Update: {
          action_config?: Json;
          action_type?: string;
          business_id?: string | null;
          created_at?: string;
          enabled?: boolean;
          id?: string;
          instagram_connection_id?: string;
          name?: string;
          organization_id?: string;
          trigger_config?: Json;
          trigger_type?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "instagram_automation_rules_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "instagram_automation_rules_instagram_connection_id_fkey";
            columns: ["instagram_connection_id"];
            isOneToOne: false;
            referencedRelation: "instagram_connections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "instagram_automation_rules_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      instagram_comment_events: {
        Row: {
          action_taken: string;
          comment_id: string;
          created_at: string;
          id: string;
          instagram_connection_id: string;
          matched_rule_id: string | null;
          organization_id: string;
        };
        Insert: {
          action_taken?: string;
          comment_id: string;
          created_at?: string;
          id?: string;
          instagram_connection_id: string;
          matched_rule_id?: string | null;
          organization_id: string;
        };
        Update: {
          action_taken?: string;
          comment_id?: string;
          created_at?: string;
          id?: string;
          instagram_connection_id?: string;
          matched_rule_id?: string | null;
          organization_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "instagram_comment_events_instagram_connection_id_fkey";
            columns: ["instagram_connection_id"];
            isOneToOne: false;
            referencedRelation: "instagram_connections";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "instagram_comment_events_matched_rule_id_fkey";
            columns: ["matched_rule_id"];
            isOneToOne: false;
            referencedRelation: "instagram_automation_rules";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "instagram_comment_events_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
        ];
      };
      whatsapp_number_orders: {
        Row: {
          business_id: string | null;
          created_at: string;
          failure_reason: string | null;
          id: string;
          organization_id: string;
          phone_number: string;
          requested_by: string | null;
          status: string;
          updated_at: string;
          vobiz_order_id: string | null;
          whatsapp_connection_id: string | null;
        };
        Insert: {
          business_id?: string | null;
          created_at?: string;
          failure_reason?: string | null;
          id?: string;
          organization_id: string;
          phone_number: string;
          requested_by?: string | null;
          status?: string;
          updated_at?: string;
          vobiz_order_id?: string | null;
          whatsapp_connection_id?: string | null;
        };
        Update: {
          business_id?: string | null;
          created_at?: string;
          failure_reason?: string | null;
          id?: string;
          organization_id?: string;
          phone_number?: string;
          requested_by?: string | null;
          status?: string;
          updated_at?: string;
          vobiz_order_id?: string | null;
          whatsapp_connection_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "whatsapp_number_orders_business_id_fkey";
            columns: ["business_id"];
            isOneToOne: false;
            referencedRelation: "businesses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "whatsapp_number_orders_organization_id_fkey";
            columns: ["organization_id"];
            isOneToOne: false;
            referencedRelation: "organizations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "whatsapp_number_orders_whatsapp_connection_id_fkey";
            columns: ["whatsapp_connection_id"];
            isOneToOne: false;
            referencedRelation: "whatsapp_connections";
            referencedColumns: ["id"];
          },
        ];
      };
      whatsapp_notifications: {
        Row: {
          attempts: number;
          booking_id: string | null;
          business_id: string;
          created_at: string;
          dedupe_key: string;
          id: string;
          kind: string;
          last_error: string | null;
          locked_at: string | null;
          next_attempt_at: string;
          organization_id: string;
          payload: Json;
          payment_request_id: string | null;
          sent_at: string | null;
          skip_reason: string | null;
          status: string;
          updated_at: string;
          whatsapp_message_id: string | null;
        };
        Insert: {
          attempts?: number;
          booking_id?: string | null;
          business_id: string;
          created_at?: string;
          dedupe_key: string;
          id?: string;
          kind: string;
          last_error?: string | null;
          locked_at?: string | null;
          next_attempt_at?: string;
          organization_id: string;
          payload?: Json;
          payment_request_id?: string | null;
          sent_at?: string | null;
          skip_reason?: string | null;
          status?: string;
          updated_at?: string;
          whatsapp_message_id?: string | null;
        };
        Update: {
          attempts?: number;
          booking_id?: string | null;
          business_id?: string;
          created_at?: string;
          dedupe_key?: string;
          id?: string;
          kind?: string;
          last_error?: string | null;
          locked_at?: string | null;
          next_attempt_at?: string;
          organization_id?: string;
          payload?: Json;
          payment_request_id?: string | null;
          sent_at?: string | null;
          skip_reason?: string | null;
          status?: string;
          updated_at?: string;
          whatsapp_message_id?: string | null;
        };
        Relationships: [];
      };
      whatsapp_pending_actions: {
        Row: {
          action: string;
          business_id: string;
          conversation_id: string;
          created_at: string;
          decided_by_message_id: string | null;
          error: string | null;
          expires_at: string;
          id: string;
          organization_id: string;
          params: Json;
          proposed_in_message_id: string | null;
          result: Json | null;
          status: string;
          summary: string;
          updated_at: string;
        };
        Insert: {
          action: string;
          business_id: string;
          conversation_id: string;
          created_at?: string;
          decided_by_message_id?: string | null;
          error?: string | null;
          expires_at: string;
          id?: string;
          organization_id: string;
          params: Json;
          proposed_in_message_id?: string | null;
          result?: Json | null;
          status?: string;
          summary: string;
          updated_at?: string;
        };
        Update: {
          action?: string;
          business_id?: string;
          conversation_id?: string;
          created_at?: string;
          decided_by_message_id?: string | null;
          error?: string | null;
          expires_at?: string;
          id?: string;
          organization_id?: string;
          params?: Json;
          proposed_in_message_id?: string | null;
          result?: Json | null;
          status?: string;
          summary?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      whatsapp_suppressions: {
        Row: {
          business_id: string;
          created_at: string;
          created_by: string | null;
          details: string | null;
          id: string;
          organization_id: string;
          reason: string;
          wa_id: string;
        };
        Insert: {
          business_id: string;
          created_at?: string;
          created_by?: string | null;
          details?: string | null;
          id?: string;
          organization_id: string;
          reason: string;
          wa_id: string;
        };
        Update: {
          business_id?: string;
          created_at?: string;
          created_by?: string | null;
          details?: string | null;
          id?: string;
          organization_id?: string;
          reason?: string;
          wa_id?: string;
        };
        Relationships: [];
      };
      whatsapp_templates: {
        Row: {
          body_param_count: number;
          body_text: string | null;
          category: string;
          created_at: string;
          id: string;
          language: string;
          meta_template_id: string | null;
          name: string;
          organization_id: string;
          purpose: string | null;
          status: string;
          synced_at: string;
          updated_at: string;
          whatsapp_connection_id: string;
        };
        Insert: {
          body_param_count?: number;
          body_text?: string | null;
          category: string;
          created_at?: string;
          id?: string;
          language: string;
          meta_template_id?: string | null;
          name: string;
          organization_id: string;
          purpose?: string | null;
          status: string;
          synced_at?: string;
          updated_at?: string;
          whatsapp_connection_id: string;
        };
        Update: {
          body_param_count?: number;
          body_text?: string | null;
          category?: string;
          created_at?: string;
          id?: string;
          language?: string;
          meta_template_id?: string | null;
          name?: string;
          organization_id?: string;
          purpose?: string | null;
          status?: string;
          synced_at?: string;
          updated_at?: string;
          whatsapp_connection_id?: string;
        };
        Relationships: [];
      };
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      save_business_setup: {
        Args: { _org: string; _initial: Json; _changes: Json };
        Returns: Json;
      };
      reverse_contact_opt_out: {
        Args: {
          p_contact_id: string;
          p_organization_id: string;
          p_reason: string;
        };
        Returns: undefined;
      };
      reclaim_payment_webhook_event: {
        Args: { _event_id: string; _lease_seconds: number; _provider: string };
        Returns: string;
      };
      record_razorpay_capture: {
        Args: {
          p_amount: number;
          p_captured_at: string;
          p_currency: string;
          p_method: string | null;
          p_provider_order_id: string;
          p_provider_payment_id: string;
        };
        Returns: Json;
      };
      bootstrap_first_platform_admin: {
        Args: { p_email: string | null; p_user_id: string };
        Returns: boolean;
      };
      create_booking_atomic: {
        Args: {
          p_agent_config_id: string | null;
          p_business_id: string;
          p_calendar_connection_id: string | null;
          p_call_id: string | null;
          p_contact_id: string | null;
          p_customer_email: string | null;
          p_customer_name: string | null;
          p_customer_phone: string | null;
          p_end_at: string;
          p_hold_expires_at: string | null;
          p_idempotency_key: string | null;
          p_notes: string | null;
          p_organization_id: string;
          p_service_id: string | null;
          p_source: string;
          p_start_at: string;
          p_status: string;
          p_timezone: string;
        };
        Returns: {
          agent_config_id: string | null;
          business_id: string;
          calendar_connection_id: string | null;
          call_id: string | null;
          contact_id: string | null;
          created_at: string;
          customer_email: string | null;
          customer_name: string | null;
          customer_phone: string | null;
          end_at: string;
          google_event_id: string | null;
          hold_expires_at: string | null;
          id: string;
          idempotency_key: string | null;
          metadata: Json;
          notes: string | null;
          organization_id: string;
          service_id: string | null;
          source: string;
          start_at: string;
          status: string;
          timezone: string;
          updated_at: string;
        };
      };
      create_booking_payment_hold: {
        Args: {
          p_agent_config_id: string | null;
          p_business_id: string;
          p_calendar_connection_id: string | null;
          p_call_id: string | null;
          p_contact_id: string | null;
          p_customer_email: string | null;
          p_customer_name: string | null;
          p_customer_phone: string | null;
          p_end_at: string;
          p_hold_expires_at: string | null;
          p_idempotency_key: string | null;
          p_organization_id: string;
          p_service_id: string | null;
          p_source: string;
          p_start_at: string;
          p_timezone: string;
        };
        Returns: {
          agent_config_id: string | null;
          business_id: string;
          calendar_connection_id: string | null;
          call_id: string | null;
          contact_id: string | null;
          created_at: string;
          customer_email: string | null;
          customer_name: string | null;
          customer_phone: string | null;
          end_at: string;
          google_event_id: string | null;
          hold_expires_at: string | null;
          id: string;
          idempotency_key: string | null;
          metadata: Json;
          notes: string | null;
          organization_id: string;
          service_id: string | null;
          source: string;
          start_at: string;
          status: string;
          timezone: string;
          updated_at: string;
        };
      };
      enqueue_whatsapp_notification: {
        Args: {
          p_booking_id: string | null;
          p_business_id: string;
          p_dedupe_key: string;
          p_delay: unknown;
          p_kind: string;
          p_organization_id: string;
          p_payload: Json;
          p_payment_request_id: string | null;
        };
        Returns: undefined;
      };
      reschedule_booking_atomic: {
        Args: {
          p_booking_id: string;
          p_new_end_at: string;
          p_new_start_at: string;
          p_organization_id: string;
        };
        Returns: {
          agent_config_id: string | null;
          business_id: string;
          calendar_connection_id: string | null;
          call_id: string | null;
          contact_id: string | null;
          created_at: string;
          customer_email: string | null;
          customer_name: string | null;
          customer_phone: string | null;
          end_at: string;
          google_event_id: string | null;
          hold_expires_at: string | null;
          id: string;
          idempotency_key: string | null;
          metadata: Json;
          notes: string | null;
          organization_id: string;
          service_id: string | null;
          source: string;
          start_at: string;
          status: string;
          timezone: string;
          updated_at: string;
        };
      };
      cancel_booking_atomic: {
        Args: {
          p_booking_id: string;
          p_organization_id: string;
          p_reason: string | null;
        };
        Returns: {
          agent_config_id: string | null;
          business_id: string;
          calendar_connection_id: string | null;
          call_id: string | null;
          contact_id: string | null;
          created_at: string;
          customer_email: string | null;
          customer_name: string | null;
          customer_phone: string | null;
          end_at: string;
          google_event_id: string | null;
          hold_expires_at: string | null;
          id: string;
          idempotency_key: string | null;
          metadata: Json;
          notes: string | null;
          organization_id: string;
          service_id: string | null;
          source: string;
          start_at: string;
          status: string;
          timezone: string;
          updated_at: string;
        };
      };
      apply_business_schedule_override: {
        Args: {
          p_business_id: string;
          p_intervals: Json;
          p_is_full_day_closure: boolean;
          p_organization_id: string;
          p_override_date: string;
          p_reason: string | null;
        };
        Returns: {
          business_id: string;
          created_at: string;
          created_by: string | null;
          id: string;
          intervals: Json;
          is_full_day_closure: boolean;
          organization_id: string;
          override_date: string;
          reason: string | null;
          updated_at: string;
        };
      };
      remove_business_schedule_override: {
        Args: { p_business_id: string; p_organization_id: string; p_override_date: string };
        Returns: undefined;
      };
      set_business_weekly_hours: {
        Args: {
          p_business_id: string;
          p_day_of_week: number;
          p_intervals: Json;
          p_is_closed: boolean;
          p_organization_id: string;
        };
        Returns: undefined;
      };
      validate_booking_schedule: {
        Args: {
          p_business_id: string;
          p_end_at: string;
          p_start_at: string;
          p_timezone: string;
        };
        Returns: undefined;
      };
      business_effective_open_ranges: {
        Args: { p_business_id: string; p_date: string; p_timezone: string };
        Returns: { range_end: string; range_start: string }[];
      };
      customer_rate: { Args: { _key: string; _org: string }; Returns: number };
      claim_jobs: {
        Args: { _lease_seconds: number; _limit: number; _worker: string };
        Returns: Database["public"]["Tables"]["jobs"]["Row"][];
      };
      complete_job: {
        Args: { _id: string; _result?: Json; _worker: string };
        Returns: boolean;
      };
      enqueue_job: {
        Args: {
          _idempotency_key: string;
          _kind: string;
          _max_attempts?: number;
          _organization_id?: string;
          _payload: Json;
          _run_at?: string;
        };
        Returns: { created: boolean; id: string }[];
      };
      fail_job: {
        Args: { _error: string; _id: string; _retryable?: boolean; _worker: string };
        Returns: string;
      };
      job_queue_stats: {
        Args: Record<PropertyKey, never>;
        Returns: {
          jobs: number;
          kind: string;
          oldest_due_seconds: number | null;
          status: string;
        }[];
      };
      prune_jobs: {
        Args: { _older_than?: unknown };
        Returns: number;
      };
      requeue_dead_job: {
        Args: { _id: string };
        Returns: boolean;
      };
      debit_wallet_for_call: {
        Args: {
          _amount: number;
          _call_id: string;
          _description: string;
          _org: string;
        };
        Returns: { already_applied: boolean; applied: boolean; balance: number }[];
      };
      feature_locked: {
        Args: { _feature: string; _org: string };
        Returns: boolean;
      };
      wallet_can_afford: {
        Args: { _amount: number; _org: string };
        Returns: boolean;
      };
      has_org_role: {
        Args: {
          _org: string;
          _roles: Database["public"]["Enums"]["member_role"][];
        };
        Returns: boolean;
      };
      increment_rate_limit: {
        Args: { _key: string; _window_start: string };
        Returns: number;
      };
      is_org_member: { Args: { _org: string }; Returns: boolean };
      is_platform_admin: { Args: never; Returns: boolean };
      platform_admin_role: {
        Args: never;
        Returns: Database["public"]["Enums"]["platform_role"];
      };
      wallet_balance: { Args: { _org: string }; Returns: number };
    };
    Enums: {
      account_status:
        "payment_required" | "setup_in_progress" | "active" | "suspended" | "cancelled";
      entitlement_source: "admin" | "subscription" | "trial" | "system";
      lifecycle_status:
        | "not_provisioned"
        | "setup_payment_pending"
        | "setup_paid"
        | "provisioning"
        | "ready"
        | "active"
        | "suspended"
        | "cancelled"
        | "archived";
      member_role: "owner" | "admin" | "manager" | "staff" | "viewer";
      platform_role: "super_admin" | "admin" | "support" | "finance" | "operations";
      subscription_status: "trial" | "active" | "past_due" | "cancelled" | "expired" | "suspended";
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">;

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">];

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R;
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R;
      }
      ? R
      : never
    : never;

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I;
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I;
      }
      ? I
      : never
    : never;

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U;
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U;
      }
      ? U
      : never
    : never;

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    keyof DefaultSchema["Enums"] | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never;

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    keyof DefaultSchema["CompositeTypes"] | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never;

export const Constants = {
  public: {
    Enums: {
      account_status: ["payment_required", "setup_in_progress", "active", "suspended", "cancelled"],
      entitlement_source: ["admin", "subscription", "trial", "system"],
      lifecycle_status: [
        "not_provisioned",
        "setup_payment_pending",
        "setup_paid",
        "provisioning",
        "ready",
        "active",
        "suspended",
        "cancelled",
        "archived",
      ],
      member_role: ["owner", "admin", "manager", "staff", "viewer"],
      platform_role: ["super_admin", "admin", "support", "finance", "operations"],
      subscription_status: ["trial", "active", "past_due", "cancelled", "expired", "suspended"],
    },
  },
} as const;
